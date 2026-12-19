import { loadConfig } from '../src/config.js';
import { describe, expect, it } from 'vitest';
import { ConversationNotWithAiError, LeadOptedOutError } from '@crm/agent-core';
import { ApiError, HttpAgentApi } from '../src/http-api.js';

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fn, calls };
}

const T = '11111111-1111-4111-8111-111111111111';

describe('HttpAgentApi', () => {
  it('sends replies to /internal with the bearer token and tenantId in the body', async () => {
    const f = fakeFetch(200, { messageIds: ['a', 'b'], created: true });
    const api = new HttpAgentApi({ baseUrl: 'http://api:3000/', token: 'secret-token-123456', fetch: f.fn });
    const res = await api.sendReplies(T, 'conv', { messages: ['oi', 'tudo bem?'], dedupeKey: 'turn__x' });
    expect(res).toEqual({ messageIds: ['a', 'b'], created: true });
    expect(f.calls[0]!.url).toBe('http://api:3000/internal/conversations/conv/replies');
    expect(f.calls[0]!.init.method).toBe('POST');
    expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer secret-token-123456');
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({ tenantId: T, messages: ['oi', 'tudo bem?'], dedupeKey: 'turn__x' });
  });

  it('maps 409 and 422 on replies to typed errors', async () => {
    const conflict = new HttpAgentApi({ baseUrl: 'http://api', token: 't', fetch: fakeFetch(409, { error: { code: 'CONFLICT', message: 'x' } }).fn });
    await expect(conflict.sendReplies(T, 'c', { messages: ['oi'], dedupeKey: 'k' })).rejects.toBeInstanceOf(ConversationNotWithAiError);
    const optOut = new HttpAgentApi({ baseUrl: 'http://api', token: 't', fetch: fakeFetch(422, { error: { code: 'UNPROCESSABLE', message: 'x' } }).fn });
    await expect(optOut.sendReplies(T, 'c', { messages: ['oi'], dedupeKey: 'k' })).rejects.toBeInstanceOf(LeadOptedOutError);
  });

  it('maps knowledge hits and queries context by tenant', async () => {
    const f = fakeFetch(200, { items: [{ chunkId: 'k1', docId: 'd', title: 'Preços', content: 'R$ 800', similarity: 0.8 }] });
    const api = new HttpAgentApi({ baseUrl: 'http://api', token: 't', fetch: f.fn });
    expect(await api.searchKnowledge(T, [0.1, 0.2], 5)).toEqual([{ id: 'k1', title: 'Preços', content: 'R$ 800', similarity: 0.8 }]);
    const g = fakeFetch(500, { error: { code: 'INTERNAL', message: 'boom' } });
    await expect(new HttpAgentApi({ baseUrl: 'http://api', token: 't', fetch: g.fn }).getContext(T, 'c')).rejects.toThrow(/500/);
    expect(g.calls[0]!.url).toBe(`http://api/internal/conversations/c/context?tenantId=${T}`);
  });

  it('fails clearly (URL, status) when the response is HTML instead of JSON', async () => {
    const html = async () => new Response('<!DOCTYPE html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const api = new HttpAgentApi({ baseUrl: 'http://127.0.0.1:3000', token: 'secret-token-123456', fetch: html });
    const err = await api.getAgentSettings('t1').catch((e: Error) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as Error).message).toContain('GET http://127.0.0.1:3000/internal/tenants/t1/agent-settings -> 200');
    expect((err as Error).message).toContain('text/html');
    expect((err as Error).message).toContain('API_URL');
    expect((err as Error).message).not.toContain('secret-token');
  });

  it('defaults API_URL to the API port 3001', () => {
    expect(loadConfig({ INTERNAL_API_TOKEN: 'x'.repeat(16) }).API_URL).toBe('http://127.0.0.1:3001');
  });
});

