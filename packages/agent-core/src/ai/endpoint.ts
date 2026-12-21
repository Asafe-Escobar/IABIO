/**
 * Custom AI base URLs (OpenAI-/Anthropic-compatible endpoints) of a tenant, without SSRF:
 * https only, no credentials in the URL, the host must resolve only to public addresses (checked
 * before the client is built and again before every request, so a later DNS change does not slip
 * a private address in) and redirects are never followed. Shared by the worker and the API.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isPublicIpAddress } from '@crm/shared';

export type HostResolver = (host: string) => Promise<LookupAddress[]>;

export class UnsafeEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeEndpointError';
  }
}

export const defaultHostResolver: HostResolver = (host) =>
  new Promise((resolve, reject) => dnsLookup(host, { all: true, verbatim: true }, (err, addrs) => (err ? reject(err) : resolve(addrs))));

/** Resolves a host and refuses it if it does not resolve or any answer is not a public address. */
export async function assertPublicHost(host: string, resolver: HostResolver = defaultHostResolver): Promise<void> {
  const bare = host.replace(/^\[|\]$/g, '');
  let addrs: LookupAddress[];
  try {
    addrs = await resolver(bare);
  } catch {
    throw new UnsafeEndpointError('the AI endpoint host does not resolve');
  }
  if (addrs.length === 0 || addrs.some((a) => !isPublicIpAddress(a.address))) {
    throw new UnsafeEndpointError('the AI endpoint resolves to a private or reserved address');
  }
}

/** Normalized base URL, or throws UnsafeEndpointError (not https, credentials, private host). */
export async function checkPublicBaseUrl(raw: string, resolver: HostResolver = defaultHostResolver): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new UnsafeEndpointError('invalid AI endpoint URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new UnsafeEndpointError('the AI endpoint must be https without credentials');
  await assertPublicHost(url.hostname, resolver);
  return raw.trim().replace(/\/+$/, '');
}

/** fetch for SDK clients on a custom endpoint: re-checks the host on every request and never follows a redirect. */
export function guardedFetch(resolver: HostResolver = defaultHostResolver, inner: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    if (url.protocol !== 'https:') throw new UnsafeEndpointError('the AI endpoint must be https');
    await assertPublicHost(url.hostname, resolver);
    return inner(input, { ...init, redirect: 'error' });
  };
}
