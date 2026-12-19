/** Single place the API learns the database type from, so routes/services don't care about the driver. */
export type { Database as Db } from '@crm/db';
