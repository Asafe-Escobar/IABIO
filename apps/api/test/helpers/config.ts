import { loadConfig, type Config } from '../../src/config.js';

export const TEST_INTERNAL_TOKEN = 'test-internal-token-0123456789abcdef';
export const TEST_JWT_SECRET = 'test-jwt-secret-0123456789abcdef0123';
export const TEST_META_SECRET = 'test-meta-app-secret';
export const TEST_META_VERIFY = 'test-meta-verify-token';
export const TEST_GOOGLE_KEY = 'test-google-key';
export const TEST_GATEWAY_SECRET = 'test-gateway-webhook-secret-0123456789';
export const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://unused/test',
    REDIS_URL: 'redis://unused:6379',
    JWT_SECRET: TEST_JWT_SECRET,
    INTERNAL_API_TOKEN: TEST_INTERNAL_TOKEN,
    META_APP_SECRET: TEST_META_SECRET,
    META_VERIFY_TOKEN: TEST_META_VERIFY,
    GOOGLE_LEADFORM_KEY: TEST_GOOGLE_KEY,
    PII_HASH_PEPPER: 'test-pii-pepper-0123456789abcdef0123',
    OUTBOX_RELAY_INTERVAL_MS: '0',
    INTEGRATIONS_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    GATEWAY_URL: 'http://gateway.test',
    GATEWAY_API_TOKEN: 'test-gateway-api-token-0123456789',
    GATEWAY_WEBHOOK_SECRET: TEST_GATEWAY_SECRET,
    ...overrides,
  });
}
