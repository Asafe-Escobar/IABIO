import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const base = { DATABASE_URL: 'postgres://x/y', JWT_SECRET: 'dev', INTERNAL_API_TOKEN: 'dev', PII_HASH_PEPPER: 'p'.repeat(32), INTEGRATIONS_ENCRYPTION_KEY: 'a'.repeat(64), GATEWAY_URL: 'http://gw:8080', GATEWAY_API_TOKEN: 'g'.repeat(40), GATEWAY_WEBHOOK_SECRET: 'w'.repeat(40) };
const strong = 'x'.repeat(40);

describe('loadConfig', () => {
  it('applies defaults', () => {
    const cfg = loadConfig(base);
    expect(cfg.API_PORT).toBe(3001);
    expect(cfg.NODE_ENV).toBe('development');
    expect(cfg.REDIS_URL).toBe('redis://localhost:6379');
    expect(cfg.CORS_ORIGINS).toEqual([]);
    expect(cfg.META_APP_SECRET).toBeUndefined();
  });

  it('coerces port and treats empty strings as unset', () => {
    const cfg = loadConfig({ ...base, API_PORT: '4000', META_APP_SECRET: '  ', CORS_ORIGINS: 'http://a.com, http://b.com' });
    expect(cfg.API_PORT).toBe(4000);
    expect(cfg.META_APP_SECRET).toBeUndefined();
    expect(cfg.CORS_ORIGINS).toEqual(['http://a.com', 'http://b.com']);
  });

  it('fails listing every missing variable without echoing values', () => {
    try {
      loadConfig({ JWT_SECRET: 'super-secret-value' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const msg = (err as Error).message;
      expect(msg).toContain('DATABASE_URL');
      expect(msg).toContain('INTERNAL_API_TOKEN');
      expect(msg).toContain('PII_HASH_PEPPER');
      expect(msg).not.toContain('super-secret-value');
    }
  });

  it('INTEGRATIONS_ENCRYPTION_KEY is required and must be 32 bytes (value never echoed)', () => {
    const { INTEGRATIONS_ENCRYPTION_KEY: _k, ...noKey } = base;
    expect(() => loadConfig(noKey)).toThrow(/INTEGRATIONS_ENCRYPTION_KEY/);
    try {
      loadConfig({ ...base, INTEGRATIONS_ENCRYPTION_KEY: 'too-short-key-value' });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toMatch(/INTEGRATIONS_ENCRYPTION_KEY/);
      expect((err as Error).message).not.toContain('too-short-key-value');
    }
    expect(loadConfig({ ...base, INTEGRATIONS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') }).INTEGRATIONS_ENCRYPTION_KEY).toBeTruthy();
  });

  it('PII_HASH_PEPPER is required and needs >= 32 chars (fail-fast, value never echoed)', () => {
    const { PII_HASH_PEPPER: _p, ...noPepper } = base;
    expect(() => loadConfig(noPepper)).toThrow(/PII_HASH_PEPPER/);
    try {
      loadConfig({ ...base, PII_HASH_PEPPER: 'short-pepper-secret' });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toMatch(/PII_HASH_PEPPER/);
      expect((err as Error).message).not.toContain('short-pepper-secret');
    }
  });

  it('requires strong secrets in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/JWT_SECRET/);
    const prod = { ...base, NODE_ENV: 'production', JWT_SECRET: strong, INTERNAL_API_TOKEN: strong };
    // production mail: resend (or smtp) with its credential, never the log provider
    expect(() => loadConfig(prod)).toThrow(/MAIL_PROVIDER/);
    expect(() => loadConfig({ ...prod, MAIL_PROVIDER: 'resend' })).toThrow(/RESEND_API_KEY/);
    expect(() => loadConfig({ ...prod, MAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_x' })).not.toThrow();
  });

  it('parses META_PAGE_TENANTS', () => {
    const t = '6f1c1f4e-2b7a-4d43-9a43-0d7b8c1f2e3a';
    expect(loadConfig({ ...base, META_PAGE_TENANTS: `123:${t}` }).META_PAGE_TENANTS.get('123')).toBe(t);
    expect(() => loadConfig({ ...base, META_PAGE_TENANTS: '123:not-a-uuid' })).toThrow(/META_PAGE_TENANTS/);
  });

  it('TRUST_PROXY defaults to false and accepts true or an IP list', () => {
    expect(loadConfig(base).TRUST_PROXY).toBe(false);
    expect(loadConfig({ ...base, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
    expect(loadConfig({ ...base, TRUST_PROXY: '10.0.0.0/8, 127.0.0.1' }).TRUST_PROXY).toEqual(['10.0.0.0/8', '127.0.0.1']);
  });
});
