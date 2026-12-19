/**
 * Public OpenAPI document (only /v1 and /health), built without Postgres or Redis: building
 * the app and rendering the spec never touches the database, the queue or the user lookup.
 * Consumed by the panel (openapi-typescript); `pnpm --filter @crm/api openapi:export`.
 */
import type { Db } from './db.js';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createMemoryPublisher } from './lib/queue.js';

const FAKE_SECRET = 'openapi-export-not-a-secret-000000000000';

/** Any database call during export is a bug: fail loudly instead of hanging. */
const noDb = new Proxy({} as Db, {
  get: (_t, prop) => {
    if (prop === 'then') return undefined;
    throw new Error(`openapi export must not use the database (db.${String(prop)})`);
  },
});

type OpenApiDoc = { paths?: Record<string, unknown>; tags?: { name: string }[]; [k: string]: unknown };

export const PUBLIC_PATH = /^\/(v1\/|health)/;

const REF = /"#\/components\/schemas\/([^"]+)"/g;

function reachableSchemas(root: unknown, all: Record<string, unknown>): Record<string, unknown> {
  const keep = new Set<string>();
  const queue = [JSON.stringify(root)];
  while (queue.length) {
    for (const [, name] of (queue.pop() ?? '').matchAll(REF)) {
      if (!name || keep.has(name) || !(name in all)) continue;
      keep.add(name);
      queue.push(JSON.stringify(all[name]));
    }
  }
  return Object.fromEntries(Object.entries(all).filter(([name]) => keep.has(name)));
}

export async function buildOpenApiDocument(): Promise<OpenApiDoc> {
  const config = loadConfig({
    NODE_ENV: 'development',
    DATABASE_URL: 'postgres://unused/openapi',
    JWT_SECRET: FAKE_SECRET,
    INTERNAL_API_TOKEN: FAKE_SECRET,
    PII_HASH_PEPPER: FAKE_SECRET,
    GOOGLE_LEADFORM_KEY: FAKE_SECRET,
    OUTBOX_RELAY_INTERVAL_MS: '0',
    INTEGRATIONS_ENCRYPTION_KEY: 'f'.repeat(64),
    GATEWAY_URL: 'http://gateway.invalid',
    GATEWAY_API_TOKEN: FAKE_SECRET,
    GATEWAY_WEBHOOK_SECRET: FAKE_SECRET,
  });
  const app = await buildApp({ config, db: noDb, publisher: createMemoryPublisher(), logger: false, userLookup: async () => null });
  try {
    await app.ready();
    const doc = structuredClone(app.swagger()) as OpenApiDoc;
    doc.paths = Object.fromEntries(Object.entries(doc.paths ?? {}).filter(([path]) => PUBLIC_PATH.test(path)));
    const used = new Set(
      Object.values(doc.paths).flatMap((ops) => Object.values(ops as Record<string, { tags?: string[] }>).flatMap((op) => op.tags ?? [])),
    );
    doc.tags = (doc.tags ?? []).filter((t) => used.has(t.name));
    const components = doc['components'] as { securitySchemes?: Record<string, unknown>; schemas?: Record<string, unknown> } | undefined;
    if (components?.securitySchemes) delete components.securitySchemes['internalToken'];
    // Keep only schemas reachable from the public paths (drops the unused `*Input` twins).
    if (components?.schemas) components.schemas = reachableSchemas(doc.paths, components.schemas);
    return doc;
  } finally {
    await app.close();
  }
}
