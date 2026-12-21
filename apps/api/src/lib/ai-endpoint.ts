/**
 * Custom AI base URLs (OpenAI-/Anthropic-compatible endpoints) are a tenant's own business:
 * only with the tenant's own key (never the platform key, which would leak to that host),
 * only https to a public address (no SSRF into the private network) and never following
 * redirects. Clinical data never goes to a custom endpoint (only the official provider).
 */
import { AppError } from '../errors.js';
import { resolvePublicHost, type HostResolver } from './safe-http.js';

/** fetch for SDK clients pointed at a custom base URL: a redirect is an error. */
export const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' });

/** The base URL to use, or null (official host). Throws 422 if it is not https to a public host. */
export async function checkedBaseUrl(
  cfg: { keySource?: string | undefined; baseUrl?: string | null | undefined },
  resolver?: HostResolver,
): Promise<string | null> {
  const raw = cfg.baseUrl?.trim();
  if (!raw || cfg.keySource !== 'own') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('UNPROCESSABLE', 'URL base da IA inválida');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new AppError('UNPROCESSABLE', 'URL base da IA: só https, sem credenciais');
  try {
    await resolvePublicHost(url.hostname.replace(/^\[|\]$/g, ''), resolver);
  } catch {
    throw new AppError('UNPROCESSABLE', 'URL base da IA aponta para rede privada ou não resolve');
  }
  return raw.replace(/\/+$/, '');
}

/** Clinical AI (records, exams, voice) only on the official provider endpoint. */
export function assertOfficialEndpoint(baseUrl: string | null | undefined) {
  if (baseUrl) throw new AppError('UNPROCESSABLE', 'IA clínica só usa o endpoint oficial do provedor (com contrato de tratamento de dados); remova a URL base customizada');
}
