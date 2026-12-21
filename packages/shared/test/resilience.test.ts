import { describe, expect, it } from 'vitest';
import { isTransientConnectionError } from '../src/resilience.js';

const withCode = (code: string, message = 'boom') => Object.assign(new Error(message), { code });

describe('isTransientConnectionError', () => {
  it('accepts socket, postgres-js, SQLSTATE and Redis connection failures', () => {
    for (const err of [
      withCode('ECONNRESET', 'read ECONNRESET'),
      withCode('EPIPE'),
      withCode('ECONNREFUSED'),
      withCode('ETIMEDOUT'),
      withCode('CONNECTION_CLOSED', 'write CONNECTION_CLOSED db.example:5432'),
      withCode('CONNECT_TIMEOUT'),
      withCode('08006'),
      withCode('57P01'),
      withCode('53300'),
      withCode('NR_CLOSED'),
    ]) {
      expect(isTransientConnectionError(err)).toBe(true);
    }
  });

  it('accepts the postgres-js stale-socket TypeError thrown from connection.js', () => {
    const err = new TypeError("Cannot read properties of null (reading 'write')");
    err.stack = [
      "TypeError: Cannot read properties of null (reading 'write')",
      '    at Immediate.nextWrite (file:///app/node_modules/.pnpm/postgres@3.4.11/node_modules/postgres/src/connection.js:258:22)',
      '    at process.processImmediate (node:internal/timers:484:21)',
    ].join('\n');
    expect(isTransientConnectionError(err)).toBe(true);
  });

  it('rejects ordinary bugs and non-connection errors', () => {
    expect(isTransientConnectionError(new Error('boom'))).toBe(false);
    expect(isTransientConnectionError(withCode('23505', 'duplicate key'))).toBe(false);
    expect(isTransientConnectionError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false);
    // A null-socket TypeError from our own code is not a driver failure.
    const ours = new TypeError("Cannot read properties of null (reading 'write')");
    ours.stack = "TypeError: Cannot read properties of null (reading 'write')\n    at handler (file:///app/apps/api/src/routes/foo.ts:10:5)";
    expect(isTransientConnectionError(ours)).toBe(false);
    expect(isTransientConnectionError('ECONNRESET')).toBe(false);
    expect(isTransientConnectionError(null)).toBe(false);
    expect(isTransientConnectionError(undefined)).toBe(false);
  });
});
