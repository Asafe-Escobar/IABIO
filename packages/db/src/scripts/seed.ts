import { createLogger } from '@crm/shared';
import { createDb } from '../client.js';
import { seed } from '../seed.js';

const log = createLogger('db-seed');
const handle = createDb(undefined, { max: 1 });

const opts = {
  ...(process.env.SEED_TENANT_NAME ? { tenantName: process.env.SEED_TENANT_NAME } : {}),
  ...(process.env.SEED_TENANT_SLUG ? { tenantSlug: process.env.SEED_TENANT_SLUG } : {}),
  ...(process.env.SEED_ADMIN_EMAIL ? { adminEmail: process.env.SEED_ADMIN_EMAIL } : {}),
  ...(process.env.SEED_ADMIN_PASSWORD ? { adminPassword: process.env.SEED_ADMIN_PASSWORD } : {}),
};

seed(handle.db, opts)
  .then((r) => log.info(r, 'seed done'))
  .catch((err: unknown) => {
    log.error({ err }, 'seed failed');
    process.exitCode = 1;
  })
  .finally(() => handle.close());
