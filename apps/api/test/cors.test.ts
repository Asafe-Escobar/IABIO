import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ CORS_ORIGINS: 'http://localhost:3000' });
});
afterAll(() => env.close());

describe('CORS', () => {
  it.each(['PUT', 'PATCH', 'DELETE'])('preflight allows %s from the panel origin', async (method) => {
    const res = await env.app.inject({
      method: 'OPTIONS',
      url: '/v1/conversations/x',
      headers: { origin: 'http://localhost:3000', 'access-control-request-method': method },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(String(res.headers['access-control-allow-methods'])).toContain(method);
  });
});
