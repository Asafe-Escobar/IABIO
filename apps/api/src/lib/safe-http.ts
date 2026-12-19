/**
 * Outbound HTTPS to tenant-supplied hosts (MCP servers) without SSRF:
 * - the host is resolved by our own `lookup`, which refuses the connection when
 *   any resolved address is not public (`isPublicIpAddress`); the check runs at
 *   connect time, so DNS rebinding between a check and the request cannot slip a
 *   private address in;
 * - HTTPS only, redirects are never followed, the body is capped and the whole
 *   request has a timeout.
 * Error messages never contain headers (tokens) or the response body.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import { isPublicIpAddress } from '@crm/shared';

export class SafeHttpError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SafeHttpError';
  }
}

export interface SafeHttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface SafeHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export type HostResolver = (host: string) => Promise<LookupAddress[]>;

const defaultResolver: HostResolver = (host) =>
  new Promise((resolve, reject) => dnsLookup(host, { all: true, verbatim: true }, (err, addrs) => (err ? reject(err) : resolve(addrs))));

/** Resolves a host and refuses it if any answer is not a public address. */
export async function resolvePublicHost(host: string, resolver: HostResolver = defaultResolver): Promise<LookupAddress[]> {
  let addrs: LookupAddress[];
  try {
    addrs = await resolver(host);
  } catch {
    throw new SafeHttpError('Não foi possível resolver o endereço do servidor');
  }
  if (addrs.length === 0) throw new SafeHttpError('Não foi possível resolver o endereço do servidor');
  if (addrs.some((a) => !isPublicIpAddress(a.address))) throw new SafeHttpError('O servidor resolve para um endereço de rede privada ou reservada');
  return addrs;
}

export type SafeHttp = (req: SafeHttpRequest) => Promise<SafeHttpResponse>;

export function createSafeHttp(resolver: HostResolver = defaultResolver): SafeHttp {
  const guardedLookup: LookupFunction = (hostname, options, callback) => {
    resolvePublicHost(hostname, resolver).then(
      (addrs) => {
        const opts = options as { all?: boolean; family?: number };
        const list = opts.family ? addrs.filter((a) => a.family === opts.family) : addrs;
        if (list.length === 0) return callback(new SafeHttpError('Sem endereço compatível'), '', 0);
        if (opts.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
        const first = list[0] as LookupAddress;
        callback(null, first.address, first.family);
      },
      (err: Error) => callback(err as NodeJS.ErrnoException, '', 0),
    );
  };

  return (req) =>
    new Promise((resolve, reject) => {
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        return reject(new SafeHttpError('URL inválida'));
      }
      if (url.protocol !== 'https:') return reject(new SafeHttpError('Só HTTPS é permitido'));
      const maxBytes = req.maxBytes ?? 1_000_000;
      const r = request(
        url,
        {
          method: req.method ?? 'GET',
          headers: { ...req.headers, ...(req.body !== undefined ? { 'content-length': Buffer.byteLength(req.body).toString() } : {}) },
          lookup: guardedLookup,
          timeout: req.timeoutMs ?? 10_000,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            return reject(new SafeHttpError('O servidor respondeu com redirecionamento (não seguido)', status));
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > maxBytes) {
              r.destroy(new SafeHttpError('Resposta grande demais'));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', () => reject(new SafeHttpError('Conexão interrompida')));
        },
      );
      r.on('timeout', () => r.destroy(new SafeHttpError('Tempo esgotado ao conectar ao servidor')));
      r.on('error', (err) => reject(err instanceof SafeHttpError ? err : new SafeHttpError('Falha de conexão com o servidor')));
      if (req.body !== undefined) r.write(req.body);
      r.end();
    });
}
