import { describe, expect, it } from 'vitest';
import { createDb, DB_POOL_DEFAULTS, dbBackoffSeconds } from '../src/client.js';

describe('createDb pool settings', () => {
  it('recycles idle connections and keeps the socket alive by default', async () => {
    const handle = createDb('postgres://user:pass@127.0.0.1:1/unused');
    try {
      const opts = handle.client.options;
      expect(opts.idle_timeout).toBe(DB_POOL_DEFAULTS.idleTimeoutSeconds);
      expect(opts.max_lifetime).toBe(DB_POOL_DEFAULTS.maxLifetimeSeconds);
      expect(opts.keep_alive).toBe(DB_POOL_DEFAULTS.keepAliveSeconds);
      expect(opts.connect_timeout).toBe(DB_POOL_DEFAULTS.connectTimeoutSeconds);
      expect(opts.backoff).toBe(dbBackoffSeconds);
    } finally {
      await handle.close().catch(() => {});
    }
  });

  it('honours overrides and backs off exponentially up to 10 s', async () => {
    const backoffSeconds = (n: number) => n;
    const handle = createDb('postgres://user:pass@127.0.0.1:1/unused', {
      idleTimeoutSeconds: 5,
      maxLifetimeSeconds: 60,
      keepAliveSeconds: 3,
      connectTimeoutSeconds: 2,
      backoffSeconds,
    });
    try {
      const opts = handle.client.options;
      expect(opts.idle_timeout).toBe(5);
      expect(opts.max_lifetime).toBe(60);
      expect(opts.keep_alive).toBe(3);
      expect(opts.connect_timeout).toBe(2);
      expect(opts.backoff).toBe(backoffSeconds);
    } finally {
      await handle.close().catch(() => {});
    }
    expect([0, 1, 2, 3, 4, 5, 10].map(dbBackoffSeconds)).toEqual([0.5, 1, 2, 4, 8, 10, 10]);
  });
});
