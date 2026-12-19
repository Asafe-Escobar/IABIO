import { createLogger } from '@crm/shared';
import { runMigrations } from '../client.js';

const log = createLogger('db-migrate');
runMigrations()
  .then(() => log.info('migrations applied'))
  .catch((err: unknown) => {
    log.error({ err }, 'migration failed');
    process.exitCode = 1;
  });
