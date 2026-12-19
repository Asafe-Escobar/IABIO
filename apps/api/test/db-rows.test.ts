import { describe, expect, it } from 'vitest';
import { rowsOf } from '../src/lib/db-rows.js';

describe('rowsOf', () => {
  it('reads postgres-js arrays and PGlite {rows}', () => {
    expect(rowsOf<{ n: number }>([{ n: 1 }])).toEqual([{ n: 1 }]);
    expect(rowsOf<{ n: number }>({ rows: [{ n: 2 }] })).toEqual([{ n: 2 }]);
    expect(rowsOf({ count: 0 })).toEqual([]);
    expect(rowsOf(undefined)).toEqual([]);
  });
});
