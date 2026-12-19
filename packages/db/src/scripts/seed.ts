import { createLogger } from '@crm/shared';
import { createDb } from '../client.js';
import { seed, seedSuperAdmin } from '../seed.js';

const log = createLogger('db-seed');

if (process.env.NODE_ENV === 'production') {
  const pwd = process.env.SEED_ADMIN_PASSWORD ?? '';
  if (!process.env.SEED_ADMIN_EMAIL || pwd.length < 12) {
    log.error('in production SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (>= 12 chars) are required');
    process.exit(1);
  }
}

const handle = createDb(undefined, { max: 1 });

const opts = {
  ...(process.env.SEED_TENANT_NAME ? { tenantName: process.env.SEED_TENANT_NAME } : {}),
  ...(process.env.SEED_TENANT_SLUG ? { tenantSlug: process.env.SEED_TENANT_SLUG } : {}),
  ...(process.env.SEED_ADMIN_EMAIL ? { adminEmail: process.env.SEED_ADMIN_EMAIL } : {}),
  ...(process.env.SEED_ADMIN_PASSWORD ? { adminPassword: process.env.SEED_ADMIN_PASSWORD } : {}),
};

seed(handle.db, opts)
  .then(async (r) => {
    const superAdmin = await seedSuperAdmin(handle.db, {
      email: process.env.SUPER_ADMIN_EMAIL,
      password: process.env.SUPER_ADMIN_PASSWORD,
      name: process.env.SUPER_ADMIN_NAME,
    });
    log.info({ ...r, superAdmin: superAdmin ?? 'skipped (SUPER_ADMIN_EMAIL/SUPER_ADMIN_PASSWORD empty)' }, 'seed done');
  })
  .catch((err: unknown) => {
    log.error({ err }, 'seed failed');
    process.exitCode = 1;
  })
  .finally(() => handle.close());
