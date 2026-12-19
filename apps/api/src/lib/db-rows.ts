/**
 * Rows of a raw `db.execute(sql...)` result. postgres-js (production) returns the rows array
 * itself; PGlite (tests) returns `{ rows }`.
 */
export function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}
