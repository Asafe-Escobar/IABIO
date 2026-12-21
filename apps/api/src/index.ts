/**
 * Process entrypoint: config → Postgres → Redis publisher → Fastify (+ Socket.IO) → workers.
 * Graceful shutdown on SIGTERM/SIGINT closes everything in reverse order.
 */
import { createDb, sql } from '@crm/db';
import { createLogger, installConnectionErrorGuards } from '@crm/shared';
import { reindexEmbeddings } from './services/embeddings.js';
import { buildApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { createBullPublisher } from './lib/queue.js';
import { startWorkers, type Workers } from './workers/index.js';
import { createMetaGraphFetcher } from './workers/lead-forms.js';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  // A dropped Postgres/Redis connection must never kill the API: the pool reconnects and the
  // relay retries. Non-connection errors still exit.
  const guardLog = createLogger('api');
  installConnectionErrorGuards(guardLog);
  const database = createDb(config.DATABASE_URL);
  const publisher = createBullPublisher(config.REDIS_URL, (err) => guardLog.error({ err: err.message }, 'redis error'));
  const app = await buildApp({
    config,
    db: database.db,
    publisher,
    healthChecks: {
      db: async () => {
        await database.db.execute(sql`select 1`);
        return true;
      },
    },
  });

  let workers: Workers | undefined;
  if (config.RUN_WORKERS) {
    // Tenants indexed with another embedding model are re-embedded in the background.
    void reindexEmbeddings(database.db, app.embedderFor, { staleOnly: true, log: (m) => app.log.info(m) }).catch((err: unknown) =>
      app.log.error({ err: err instanceof Error ? err.message : String(err) }, 'embedding reindex failed; run pnpm embeddings:reindex'),
    );
    workers = startWorkers({
      redisUrl: config.REDIS_URL,
      log: app.log,
      deps: {
        ctx: { db: database.db, realtime: app.realtime },
        meta: config.META_PAGE_ACCESS_TOKEN ? createMetaGraphFetcher({ accessToken: config.META_PAGE_ACCESS_TOKEN, apiVersion: config.META_GRAPH_VERSION }) : undefined,
      },
    });
  }

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    try {
      await app.close(); // stops accepting requests, drops sockets
      await workers?.close();
      await publisher.close();
      await database.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: config.API_HOST, port: config.API_PORT });
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
