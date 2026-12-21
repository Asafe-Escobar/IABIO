/**
 * "Testar conexão" for each connector. Every check is the cheapest call that
 * proves the credential works (no tokens spent where avoidable), against a fixed
 * provider host. Results carry our own short messages, never the provider's
 * response text (providers sometimes echo the key back).
 */
import Anthropic from '@anthropic-ai/sdk';
import { checkedBaseUrl, noRedirectFetch } from './ai-endpoint.js';
import type { IntegrationProvider } from '@crm/shared';

export type ConnectionResult = { ok: true } | { ok: false; error: string };

export interface ConnectionTestInput {
  provider: IntegrationProvider;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  /** Platform-level credentials (env) used when the tenant chose them. */
  platform: { anthropicApiKey?: string | undefined; openaiApiKey?: string | undefined; metaGraphVersion: string };
  /** Secrets of other connectors of the same tenant (Google OAuth client for Calendar). */
  related: Partial<Record<IntegrationProvider, Record<string, string>>>;
}

export type ConnectionTester = (input: ConnectionTestInput) => Promise<ConnectionResult>;

const TIMEOUT_MS = 10_000;
const fail = (error: string): ConnectionResult => ({ ok: false, error });

function httpFailure(service: string, status: number): ConnectionResult {
  if (status === 401) return fail(`${service}: credencial inválida`);
  if (status === 403) return fail(`${service}: credencial sem permissão`);
  if (status === 404) return fail(`${service}: recurso não encontrado`);
  if (status === 429) return fail(`${service}: limite de requisições atingido, tente de novo`);
  return fail(`${service}: resposta HTTP ${status}`);
}

async function probe(service: string, url: string, init: RequestInit): Promise<ConnectionResult> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return fail(`${service}: falha de conexão`);
  }
  await res.body?.cancel().catch(() => undefined);
  return res.ok ? { ok: true } : httpFailure(service, res.status);
}

/**
 * Custom API base URL (OpenAI-/Anthropic-compatible endpoint): only with the tenant's own key,
 * https to a public host (checked here, before any request); never followed through redirects.
 */
async function customBase(config: Record<string, unknown>): Promise<string | undefined> {
  const v = config.baseUrl;
  if (typeof v !== 'string' || !v.trim()) return undefined;
  return (await checkedBaseUrl({ keySource: typeof config.keySource === 'string' ? config.keySource : undefined, baseUrl: v })) ?? undefined;
}

function anthropicFailure(err: unknown, model: string): ConnectionResult {
  if (err instanceof Anthropic.NotFoundError) return fail(`Anthropic: modelo não encontrado (${model})`);
  if (err instanceof Anthropic.AuthenticationError) return fail('Anthropic: chave inválida');
  if (err instanceof Anthropic.PermissionDeniedError) return fail('Anthropic: chave sem permissão');
  if (err instanceof Anthropic.RateLimitError) return fail('Anthropic: limite de requisições atingido, tente de novo');
  if (err instanceof Anthropic.APIConnectionError) return fail('Anthropic: falha de conexão');
  if (err instanceof Anthropic.APIError) return fail(`Anthropic: resposta HTTP ${err.status ?? 'desconhecida'}`);
  return fail('Anthropic: erro inesperado');
}

async function testAnthropic(input: ConnectionTestInput): Promise<ConnectionResult> {
  const own = input.config.keySource === 'own';
  const apiKey = own ? input.secrets.apiKey : input.platform.anthropicApiKey;
  if (!apiKey) return fail(own ? 'Informe a chave da Anthropic' : 'Chave da plataforma não configurada na API');
  let base: string | undefined;
  try {
    base = await customBase(input.config);
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'URL base inválida');
  }
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: TIMEOUT_MS, ...(base ? { baseURL: base, fetch: noRedirectFetch } : {}) });
  if (base) {
    // Any Anthropic-compatible endpoint: one minimal message proves key, host and model.
    const model = typeof input.config.fastModel === 'string' ? input.config.fastModel : typeof input.config.mainModel === 'string' ? input.config.mainModel : '';
    if (!model) return fail('Anthropic: informe o modelo rápido');
    try {
      await client.messages.create({ model, max_tokens: 8, messages: [{ role: 'user', content: 'ok' }] }, { timeout: TIMEOUT_MS });
      return { ok: true };
    } catch (err) {
      return anthropicFailure(err, model);
    }
  }
  const models = [input.config.fastModel, input.config.mainModel].filter((m): m is string => typeof m === 'string');
  for (const model of [...new Set(models)]) {
    try {
      await client.models.retrieve(model);
    } catch (err) {
      return anthropicFailure(err, model);
    }
  }
  return { ok: true };
}

async function testOpenAI(input: ConnectionTestInput): Promise<ConnectionResult> {
  const own = input.config.keySource === 'own';
  const apiKey = own ? input.secrets.apiKey : input.platform.openaiApiKey;
  if (!apiKey) return fail(own ? 'Informe a chave da OpenAI' : 'Chave da plataforma não configurada na API');
  const models = [input.config.fastModel, input.config.mainModel].filter((m): m is string => typeof m === 'string');
  const unique = [...new Set(models)];
  let base: string | undefined;
  try {
    base = await customBase(input.config);
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'URL base inválida');
  }
  if (base) {
    // Any OpenAI-compatible endpoint: prove the key and that it lists the chosen models.
    let res: Response;
    try {
      res = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      return fail('OpenAI: falha de conexão');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return httpFailure('OpenAI', res.status);
    }
    const body = (await res.json().catch(() => null)) as { data?: { id?: unknown }[] } | null;
    const ids = Array.isArray(body?.data) ? body.data.map((m) => m?.id).filter((id): id is string => typeof id === 'string') : null;
    if (ids) for (const model of unique) if (!ids.includes(model)) return fail(`OpenAI: modelo não encontrado (${model})`);
    return { ok: true };
  }
  for (const model of unique) {
    const r = await probe('OpenAI', `https://api.openai.com/v1/models/${encodeURIComponent(model)}`, { headers: { authorization: `Bearer ${apiKey}` } });
    if (!r.ok) return r.error === 'OpenAI: recurso não encontrado' ? fail(`OpenAI: modelo não encontrado (${model})`) : r;
  }
  return { ok: true };
}

async function googleRefresh(service: string, clientId?: string, clientSecret?: string, refreshToken?: string): Promise<ConnectionResult> {
  if (!clientId || !clientSecret || !refreshToken) return fail(`${service}: credenciais OAuth incompletas`);
  const body = new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken });
  const r = await probe(service, 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  // Google answers 400 invalid_grant for a revoked or wrong refresh token.
  return !r.ok && r.error.endsWith('HTTP 400') ? fail(`${service}: autorização OAuth inválida ou revogada`) : r;
}

export const defaultConnectionTester: ConnectionTester = async (input) => {
  const { secrets, config } = input;
  switch (input.provider) {
    case 'anthropic':
      return testAnthropic(input);
    case 'openai':
      return testOpenAI(input);
    case 'voyage':
      if (!secrets.apiKey) return fail('Informe a chave da Voyage');
      return probe('Voyage', 'https://api.voyageai.com/v1/embeddings', {
        method: 'POST',
        headers: { authorization: `Bearer ${secrets.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ input: ['teste'], model: typeof config.model === 'string' ? config.model : 'voyage-3' }),
      });
    case 'transcription':
      if (!secrets.apiKey) return fail('Informe a chave do provedor de transcrição');
      return config.provider === 'whisper'
        ? probe('Whisper', 'https://api.openai.com/v1/models/whisper-1', { headers: { authorization: `Bearer ${secrets.apiKey}` } })
        : probe('Deepgram', 'https://api.deepgram.com/v1/projects', { headers: { authorization: `Token ${secrets.apiKey}` } });
    case 'meta':
      if (!secrets.pageAccessToken) return fail('Meta: informe o page access token para testar');
      return probe('Meta', `https://graph.facebook.com/${input.platform.metaGraphVersion}/me?fields=id`, {
        headers: { authorization: `Bearer ${secrets.pageAccessToken}` },
      });
    case 'google_ads':
      if (!secrets.oauthRefreshToken && secrets.leadFormKey) return fail('Google Ads: a chave do lead form não tem teste remoto; informe as credenciais OAuth');
      return googleRefresh('Google Ads', secrets.oauthClientId, secrets.oauthClientSecret, secrets.oauthRefreshToken);
    case 'google_calendar': {
      const client = input.related.google_ads ?? {};
      return googleRefresh('Google Calendar', client.oauthClientId, client.oauthClientSecret, secrets.oauthRefreshToken);
    }
  }
};

/** Removes any secret value (and common key shapes) from a message before it is stored or returned. */
export function scrubSecrets(message: string, secrets: Iterable<string>): string {
  let out = message;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('••••');
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|pa-[A-Za-z0-9_-]{8,}|EAA[A-Za-z0-9]{10,}|ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]{10,})/g, '••••');
  out = out.replace(/(bearer|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ••••');
  return out.slice(0, 300);
}
