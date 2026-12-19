import { createDb, whatsappInstances } from '@crm/db';
import { createLogger } from '@crm/shared';
import { BaileysDriver } from '@crm/whatsapp-provider';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { HttpInternalApi } from './api-client.js';
import { loadConfig } from './config.js';
import { runGuard } from './guard.js';
import { InstanceManager } from './instance-manager.js';
import { GatewayProvider } from './provider.js';
import { buildServer } from './routes.js';
import { OutboundWorkers, dbOutboundDeps, inboundDelivery } from './runtime.js';

const GUARD_INTERVAL_MS = 3_600_000;

async function main() {
  const config = loadConfig();
  const log = createLogger('gateway', { level: config.LOG_LEVEL });
  const { db, close: closeDb } = createDb(config.DATABASE_URL);
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const api = new HttpInternalApi(config.API_URL, config.INTERNAL_API_TOKEN);
  const inbound = inboundDelivery(redis, api);

  let workers: OutboundWorkers | undefined;
  const manager = new InstanceManager({
    db,
    driver: new BaileysDriver(),
    sessionKeys: config.sessionKeys,
    api,
    log,
    onInbound: (tenantId, n) => inbound.enqueue(tenantId, n),
    onConnected: (id) => workers?.ensure(id),
  });
  workers = new OutboundWorkers({ redis, deps: dbOutboundDeps(db, redis, manager), api, log });

  const queues = new Map<string, Queue>();
  const queueFor = (name: string) => {
    let q = queues.get(name);
    if (!q) queues.set(name, (q = new Queue(name, { connection: redis })));
    return q;
  };
  const provider = new GatewayProvider(manager, queueFor);

  // Every instance gets its worker (messages wait in the queue while it is not CONNECTED).
  for (const { id } of await db.select({ id: whatsappInstances.id }).from(whatsappInstances)) workers.ensure(id);
  await manager.restoreAll();

  const guard = setInterval(async () => {
    for (const i of await db.select({ id: whatsappInstances.id, tenantId: whatsappInstances.tenantId }).from(whatsappInstances)) {
      await runGuard(db, i.tenantId, i.id).catch((err) => log.error({ err, instanceId: i.id }, 'number guard failed'));
    }
  }, GUARD_INTERVAL_MS);

  const server = buildServer({ db, token: config.GATEWAY_TOKEN, manager, provider });
  await server.listen({ host: config.GATEWAY_HOST, port: config.GATEWAY_PORT });
  log.info({ port: config.GATEWAY_PORT }, 'gateway listening');

  const shutdown = async () => {
    clearInterval(guard);
    await server.close();
    await workers?.close();
    await inbound.close();
    await Promise.all([...queues.values()].map((q) => q.close()));
    redis.disconnect();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
