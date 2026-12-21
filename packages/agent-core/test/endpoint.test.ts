import { describe, expect, it } from 'vitest';
import { checkPublicBaseUrl, createCheckedAiProvider, guardedFetch, UnsafeEndpointError, type HostResolver } from '../src/index.js';

const dns = (map: Record<string, string[]>): HostResolver => async (host) => {
  const a = map[host];
  if (!a) throw new Error('ENOTFOUND');
  return a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};
const resolver = dns({ 'proxy.example': ['93.184.216.34'], 'rebind.example': ['10.0.0.5'], 'meta.example': ['169.254.169.254'], 'mixed.example': ['93.184.216.34', '127.0.0.1'] });

describe('tenant AI endpoint (SSRF)', () => {
  it('accepts https to a public host and normalizes it', async () => {
    await expect(checkPublicBaseUrl('https://proxy.example/v1/', resolver)).resolves.toBe('https://proxy.example/v1');
  });

  it.each([
    ['http://proxy.example/v1', 'not https'],
    ['https://user:pw@proxy.example/v1', 'credentials'],
    ['https://rebind.example/v1', 'public name resolving to 10.x'],
    ['https://meta.example/v1', 'cloud metadata'],
    ['https://mixed.example/v1', 'one private answer'],
    ['https://127.0.0.1/v1', 'literal loopback'],
    ['https://nowhere.example/v1', 'does not resolve'],
  ])('refuses %s (%s)', async (url) => {
    await expect(checkPublicBaseUrl(url, dns({ ...{ 'proxy.example': ['93.184.216.34'], 'rebind.example': ['10.0.0.5'], 'meta.example': ['169.254.169.254'], 'mixed.example': ['93.184.216.34', '127.0.0.1'], '127.0.0.1': ['127.0.0.1'] } }))).rejects.toBeInstanceOf(UnsafeEndpointError);
  });

  it('the worker client is never built for a private endpoint', async () => {
    await expect(createCheckedAiProvider('openai', 'sk-own', 'https://rebind.example/v1', resolver)).rejects.toBeInstanceOf(UnsafeEndpointError);
    await expect(createCheckedAiProvider('openai', 'sk-own', 'https://proxy.example/v1', resolver)).resolves.toBeDefined();
  });

  it('every request re-checks the host and refuses redirects', async () => {
    const seen: RequestInit[] = [];
    const inner = (async (_i: unknown, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response('{}');
    }) as typeof fetch;
    let target = ['93.184.216.34'];
    const f = guardedFetch(async () => target.map((address) => ({ address, family: 4 })), inner);
    await f('https://proxy.example/v1/responses', { method: 'POST' });
    expect(seen[0]!.redirect).toBe('error');
    target = ['192.168.0.1']; // DNS changed after the client was built
    await expect(f('https://proxy.example/v1/responses', { method: 'POST' })).rejects.toBeInstanceOf(UnsafeEndpointError);
    expect(seen).toHaveLength(1);
  });
});
