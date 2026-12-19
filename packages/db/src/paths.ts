import { fileURLToPath } from 'node:url';

/** Absolute path of the generated SQL migrations (packages/db/drizzle), from src/ or dist/. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../drizzle', import.meta.url));
