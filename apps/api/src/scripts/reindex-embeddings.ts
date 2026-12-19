/**
 * Re-embeds every knowledge chunk, brain entry and example with the current model (OpenAI
 * text-embedding-3-small, 1024 dims). Run once after switching from Voyage.
 * Usage: pnpm --filter @crm/api embeddings:reindex [tenantId]   (all tenants, even if up to date)
 */
import { createDb } from '@crm/db';
import { loadEncryptionKeys } from '@crm/shared';
import { loadConfig } from '../config.js';
import { openaiEmbedderFor, reindexEmbeddings } from '../services/embeddings.js';

const config = loadConfig();
const tenantId = process.argv[2];
const { db, close } = createDb(config.DATABASE_URL, { max: 2 });
try {
  const keys = loadEncryptionKeys({ INTEGRATIONS_ENCRYPTION_KEY: config.INTEGRATIONS_ENCRYPTION_KEY, INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS: config.INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS });
  const counts = await reindexEmbeddings(db, openaiEmbedderFor(db, keys, config.OPENAI_API_KEY), {
    ...(tenantId ? { tenantId } : {}),
    log: (m) => process.stdout.write(`${m}\n`),
  });
  process.stdout.write(`done: ${JSON.stringify(counts)}\n`);
} finally {
  await close();
}
