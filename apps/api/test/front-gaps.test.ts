import { eq, knowledgeChunks } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers/app.js';
import { TEST_INTERNAL_TOKEN } from './helpers/config.js';

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

/** Smallest valid PDF with one line of text (xref offsets computed). */
function tinyPdf(text: string): Buffer {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function multipart(file: { name: string; type: string; data: Buffer }, fields: Record<string, string> = {}) {
  const b = '----crmtest' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from(`\r\n--${b}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}

describe('front gaps', () => {
  it('settings/ai: any user reads score and triggers; admin changes triggers (merged); agent-settings carries them', async () => {
    const agent = await env.user('agent');
    const read = await env.app.inject({ url: '/v1/settings/ai', headers: agent.auth });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ handoffThreshold: expect.any(Number), handoffTriggers: { lead_requested_human: true, out_of_policy_negotiation: true, complaint_or_sensitive: true, knowledge_gap: true } });
    expect((await env.app.inject({ method: 'PUT', url: '/v1/settings/ai', headers: agent.auth, payload: { handoffThreshold: 60 } })).statusCode).toBe(403);

    const put = await env.app.inject({ method: 'PUT', url: '/v1/settings/ai', headers: env.admin.auth, payload: { handoffThreshold: 65, handoffTriggers: { knowledge_gap: false } } });
    expect(put.json()).toMatchObject({ handoffThreshold: 65, handoffTriggers: { knowledge_gap: false, lead_requested_human: true } });
    await env.app.inject({ method: 'PUT', url: '/v1/settings/ai', headers: env.admin.auth, payload: { handoffTriggers: { complaint_or_sensitive: false } } });
    const s = (await env.app.inject({ url: `/internal/tenants/${env.tenantId}/agent-settings`, headers: { authorization: `Bearer ${TEST_INTERNAL_TOKEN}` } })).json();
    expect(s).toMatchObject({ handoffThreshold: 65, handoffTriggers: { knowledge_gap: false, complaint_or_sensitive: false, lead_requested_human: true } });
  });

  it('upload: PDF and TXT become knowledge docs; other formats 422; agents 403', async () => {
    const pdf = multipart({ name: 'Tabela de kits.pdf', type: 'application/pdf', data: tinyPdf('Kit 3 kWp por R$ 15.900') });
    const res = await env.app.inject({ method: 'POST', url: '/v1/knowledge-docs/upload', headers: { ...env.admin.auth, ...pdf.headers }, payload: pdf.payload });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ title: 'Tabela de kits', active: true });
    expect(res.json().content).toContain('Kit 3 kWp por R$ 15.900');
    expect((await env.db.select().from(knowledgeChunks).where(eq(knowledgeChunks.docId, res.json().id)))[0]?.chunk).toContain('Kit 3 kWp');

    const txt = multipart({ name: 'faq.txt', type: 'text/plain', data: Buffer.from('Instalação em 30 dias.') }, { title: 'Perguntas frequentes' });
    const t = await env.app.inject({ method: 'POST', url: '/v1/knowledge-docs/upload', headers: { ...env.admin.auth, ...txt.headers }, payload: txt.payload });
    expect(t.json()).toMatchObject({ title: 'Perguntas frequentes', content: 'Instalação em 30 dias.' });

    const exe = multipart({ name: 'x.exe', type: 'application/octet-stream', data: Buffer.from('MZ') });
    expect((await env.app.inject({ method: 'POST', url: '/v1/knowledge-docs/upload', headers: { ...env.admin.auth, ...exe.headers }, payload: exe.payload })).statusCode).toBe(422);
    const agent = await env.user('agent');
    expect((await env.app.inject({ method: 'POST', url: '/v1/knowledge-docs/upload', headers: { ...agent.auth, ...txt.headers }, payload: txt.payload })).statusCode).toBe(403);
  });

  it('Conectar número: admin creates and pairs (QR or code, no-store); others 403; other tenant 404', async () => {
    const created = await env.app.inject({ method: 'POST', url: '/v1/instances', headers: env.admin.auth, payload: { label: 'Teste' } });
    expect(created.statusCode).toBe(201);
    const { id } = created.json();
    expect(created.json()).toMatchObject({ label: 'Teste', status: 'DISCONNECTED' });
    const qr = await env.app.inject({ method: 'POST', url: `/v1/instances/${id}/pair`, headers: env.admin.auth, payload: { method: 'qr' } });
    expect(qr.statusCode).toBe(200);
    expect(qr.json()).toMatchObject({ method: 'qr', qr: expect.any(String) });
    expect(qr.headers['cache-control']).toBe('no-store');
    expect((await env.app.inject({ method: 'POST', url: `/v1/instances/${id}/pair`, headers: env.admin.auth, payload: { method: 'code' } })).statusCode).toBe(400);
    const code = await env.app.inject({ method: 'POST', url: `/v1/instances/${id}/pair`, headers: env.admin.auth, payload: { method: 'code', phone: '+5585999990000' } });
    expect(code.json()).toMatchObject({ method: 'code', code: 'ABCD1234' });

    const manager = await env.user('manager');
    expect((await env.app.inject({ method: 'POST', url: `/v1/instances/${id}/pair`, headers: manager.auth, payload: {} })).statusCode).toBe(403);
    const other = await env.user('admin', { tenantId: await env.newTenant('t-pair') });
    expect((await env.app.inject({ method: 'POST', url: `/v1/instances/${id}/pair`, headers: other.auth, payload: {} })).statusCode).toBe(404);
  });
});
