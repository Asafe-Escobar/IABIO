import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../src/openapi.js';

type Op = { responses: Record<string, { content?: Record<string, { schema?: object }> }>; security?: unknown; tags?: string[] };

describe('public OpenAPI document (apps/api/openapi.json)', async () => {
  const doc = (await buildOpenApiDocument()) as { openapi: string; paths: Record<string, Record<string, Op>>; components: { schemas: Record<string, unknown> } };
  const ops = Object.entries(doc.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ path, method, op })));

  it('is built without database or Redis and has only /v1 and /health', () => {
    expect(doc.openapi).toMatch(/^3\./);
    expect(ops.length).toBeGreaterThan(20);
    expect(Object.keys(doc.paths).every((p) => p.startsWith('/v1/') || p.startsWith('/health'))).toBe(true);
  });

  it('every response except 204 has a JSON schema; /v1 errors use ErrorResponse', () => {
    for (const { path, method, op } of ops) {
      const codes = Object.keys(op.responses);
      expect(codes.some((c) => c.startsWith('2')), `${method} ${path}`).toBe(true);
      for (const [code, res] of Object.entries(op.responses)) {
        if (code === '204') continue;
        const schema = res.content?.['application/json']?.schema;
        expect(schema && Object.keys(schema).length > 0, `${method} ${path} ${code}`).toBe(true);
        if (path.startsWith('/v1/') && Number(code) >= 400) expect(JSON.stringify(schema)).toContain('#/components/schemas/ErrorResponse');
      }
      // login/totp and the patient anamnesis capability link are intentionally public.
      if (path.startsWith('/v1/') && !['/v1/auth/login', '/v1/auth/totp', '/v1/auth/password/forgot', '/v1/auth/password/reset', '/v1/auth/invites/{token}', '/v1/auth/invites/accept', '/v1/public/anamnesis/{token}', '/v1/public/clinical-documents/{code}', '/v1/public/institutions', '/v1/public/professional-registration'].includes(path)) expect(op.security, `${method} ${path}`).toEqual([{ bearerAuth: [] }]);
    }
  });

  it('no untyped dates; *Input schemas only for request bodies with defaults', () => {
    const responses = JSON.stringify(Object.values(doc.paths).flatMap((m) => Object.values(m).map((op) => op.responses)));
    expect(responses).not.toMatch(/schemas\/\w+Input"/);
    expect(JSON.stringify(doc.components.schemas)).not.toContain('"createdAt":{}');
  });

  it('committed openapi.json is up to date (run: pnpm --filter @crm/api openapi:export)', async () => {
    const committed = JSON.parse(await readFile(new URL('../openapi.json', import.meta.url), 'utf8'));
    expect(committed).toEqual(JSON.parse(JSON.stringify(doc)));
  });
});
