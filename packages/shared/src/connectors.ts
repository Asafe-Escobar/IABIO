/**
 * Connectors (docs/onboarding-and-connectors.md section 2): which providers a
 * tenant can configure, the non-secret `config` of each (stored as jsonb) and
 * the names of its secrets (stored encrypted, see crypto.ts). The API returns
 * `config` + `secretHints` only, never a secret.
 */
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';

/** WhatsApp is not here: instances live in `whatsapp_instances` (gateway). */
export const INTEGRATION_PROVIDERS = [
  'anthropic',
  'openai',
  'voyage',
  'transcription',
  'meta',
  'google_ads',
  'google_calendar',
] as const;
export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

export const INTEGRATION_GROUPS: Record<IntegrationProvider, 'ai' | 'ads' | 'calendar'> = {
  anthropic: 'ai',
  openai: 'ai',
  voyage: 'ai',
  transcription: 'ai',
  meta: 'ads',
  google_ads: 'ads',
  google_calendar: 'calendar',
};

/** Result of the last "Testar conexão". */
export const CONNECTION_TEST_STATUSES = ['untested', 'ok', 'error'] as const;
export type ConnectionTestStatus = (typeof CONNECTION_TEST_STATUSES)[number];

/** MCP tool mode: `read` (lookups) or `action` (side effects; reviewer checks the call). */
export const MCP_TOOL_MODES = ['read', 'action'] as const;
export type McpToolMode = (typeof MCP_TOOL_MODES)[number];

export const DEFAULT_MAIN_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_FAST_MODEL = 'claude-haiku-5-5';
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/**
 * Any model id the configured endpoint accepts: the product no longer locks vendors or model
 * names (OpenAI, Anthropic, OpenRouter, Groq, Ollama, a proxy…). Defaults are only suggestions.
 */
const apiModelId = z.string().trim().min(1).max(200);

/**
 * Optional custom API base URL of an OpenAI- or Anthropic-compatible endpoint (only with
 * keySource `own`). Absent = the official API host. Public HTTPS only: no credentials,
 * query or fragment, no internal host (same check as MCP servers). DNS, redirects and
 * clinical-data rules are enforced by the API at call time.
 */
export const apiBaseUrlSchema = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((u) => u.toLowerCase().startsWith('https://'), 'baseUrl must be HTTPS')
  .refine((u) => {
    try {
      const url = new URL(u);
      return !url.username && !url.password && !url.search && !url.hash && !u.includes('?') && !u.includes('#');
    } catch {
      return false;
    }
  }, 'baseUrl must not contain credentials, query or fragment')
  .refine((u) => isPublicUrlHost(u), 'baseUrl must be publicly reachable')
  .transform((u) => u.replace(/\/+$/, ''));

/** A custom endpoint receives the tenant's own key only: never the platform key. */
const baseUrlNeedsOwnKey = (c: { keySource: 'platform' | 'own'; baseUrl?: string | null | undefined }) => !c.baseUrl || c.keySource === 'own';
const BASE_URL_NEEDS_OWN_KEY = { message: "baseUrl requires keySource 'own'", path: ['baseUrl'] };

export const anthropicConfigSchema = z.object({
  /** `platform`: our key (env); `own`: the tenant's key, stored encrypted as secret `apiKey`. */
  keySource: z.enum(['platform', 'own']).default('platform'),
  mainModel: apiModelId.default(DEFAULT_MAIN_MODEL),
  fastModel: apiModelId.default(DEFAULT_FAST_MODEL),
  /** Custom Anthropic-compatible endpoint; absent/null = official Anthropic API. null clears it on update. */
  baseUrl: apiBaseUrlSchema.nullish(),
  effort: z.enum(EFFORT_LEVELS).default('low'),
  /** Monthly spend cap in USD; null = no cap. */
  monthlySpendLimitUsd: z.number().positive().nullable().default(null),
}).refine(baseUrlNeedsOwnKey, BASE_URL_NEEDS_OWN_KEY);
export type AnthropicConfig = z.infer<typeof anthropicConfigSchema>;

export const DEFAULT_OPENAI_MAIN_MODEL = 'gpt-5.5';
export const DEFAULT_OPENAI_FAST_MODEL = 'gpt-5.4-mini';

export const openaiConfigSchema = z.object({
  /** `platform`: our key (env); `own`: the tenant's key, stored encrypted as secret `apiKey`. */
  keySource: z.enum(['platform', 'own']).default('platform'),
  mainModel: apiModelId.default(DEFAULT_OPENAI_MAIN_MODEL),
  fastModel: apiModelId.default(DEFAULT_OPENAI_FAST_MODEL),
  /** Custom OpenAI-compatible endpoint (OpenRouter, Groq, Ollama, proxy…); absent/null = official API. null clears it on update. */
  baseUrl: apiBaseUrlSchema.nullish(),
  effort: z.enum(EFFORT_LEVELS).default('low'),
  /** Monthly spend cap in USD; null = no cap. */
  monthlySpendLimitUsd: z.number().positive().nullable().default(null),
}).refine(baseUrlNeedsOwnKey, BASE_URL_NEEDS_OWN_KEY);
export type OpenaiConfig = z.infer<typeof openaiConfigSchema>;

export const voyageConfigSchema = z.object({
  model: z.string().min(1).default('voyage-3'),
  /** Must match `EMBEDDING_DIMENSIONS` of the vector columns (1024); changing model means reindexing. */
  dimensions: z.literal(1024).default(1024),
});

export const transcriptionConfigSchema = z.object({
  provider: z.enum(['deepgram', 'whisper']).default('deepgram'),
  language: z.string().default('pt-BR'),
});

export const metaConfigSchema = z.object({
  appId: z.string().optional(),
  pageIds: z.array(z.string()).default([]),
  /** Pixel / dataset id for the Conversions API. */
  datasetId: z.string().optional(),
});

export const googleAdsConfigSchema = z.object({
  customerId: z.string().regex(/^\d{10}$/, 'customer id: 10 digits, no dashes').optional(),
  conversionActionId: z.string().optional(),
});

export const googleCalendarConfigSchema = z.object({
  calendarId: z.string().optional(),
  defaultDurationMinutes: z.number().int().min(5).max(480).default(30),
});

export const INTEGRATION_CONFIG_SCHEMAS = {
  anthropic: anthropicConfigSchema,
  openai: openaiConfigSchema,
  voyage: voyageConfigSchema,
  transcription: transcriptionConfigSchema,
  meta: metaConfigSchema,
  google_ads: googleAdsConfigSchema,
  google_calendar: googleCalendarConfigSchema,
} as const satisfies Record<IntegrationProvider, z.ZodType>;

export type IntegrationConfig<P extends IntegrationProvider = IntegrationProvider> = z.infer<
  (typeof INTEGRATION_CONFIG_SCHEMAS)[P]
>;

/** Secret names per provider (keys of the encrypted JSON object). */
export const INTEGRATION_SECRET_KEYS = {
  anthropic: ['apiKey'],
  openai: ['apiKey'],
  voyage: ['apiKey'],
  transcription: ['apiKey'],
  meta: ['appSecret', 'verifyToken', 'pageAccessToken', 'conversionsApiToken'],
  google_ads: ['leadFormKey', 'oauthClientId', 'oauthClientSecret', 'oauthRefreshToken', 'developerToken'],
  google_calendar: ['oauthRefreshToken'],
} as const satisfies Record<IntegrationProvider, readonly string[]>;

export type IntegrationSecretKey<P extends IntegrationProvider> = (typeof INTEGRATION_SECRET_KEYS)[P][number];

/** Validates a secrets object for a provider: known keys only, non-empty strings. */
export function integrationSecretsSchema<P extends IntegrationProvider>(provider: P) {
  const keys = INTEGRATION_SECRET_KEYS[provider] as readonly string[];
  return z
    .record(z.string(), z.string().min(1))
    .refine((o) => Object.keys(o).every((k) => keys.includes(k)), { message: `unknown secret for ${provider}` });
}

/** `tenant_integrations.secret_hints`: per secret, last 4 chars (or null) and when it changed. */
export type SecretHints = Record<string, { last4: string | null; updatedAt: string }>;

/** IANA special-purpose IPv4 ranges (RFC 6890 and updates): never a public server. */
const SPECIAL_IPV4: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
/** Special blocks inside global unicast 2000::/3 (anything outside 2000::/3 is refused too). */
const SPECIAL_IPV6: [string, number][] = [
  ['2001::', 23], // IETF protocol assignments (Teredo, benchmarking, ORCHID…)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (embeds an IPv4 address)
  ['3fff::', 20], // documentation (RFC 9637)
];

const nonPublic = new BlockList();
for (const [a, p] of SPECIAL_IPV4) nonPublic.addSubnet(a, p, 'ipv4');
for (const [a, p] of SPECIAL_IPV6) nonPublic.addSubnet(a, p, 'ipv6');
const globalUnicastV6 = new BlockList();
globalUnicastV6.addSubnet('2000::', 3, 'ipv6');

/**
 * True for a globally routable unicast IP (v4 or v6, brackets allowed). Also for
 * the API: resolve a server's host name at test/discovery time and refuse it
 * when any answer is not public (name checks alone are bypassed by DNS).
 */
export function isPublicIpAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '');
  const v = isIP(ip);
  if (v === 4) return !nonPublic.check(ip, 'ipv4');
  if (v === 6) return globalUnicastV6.check(ip, 'ipv6') && !nonPublic.check(ip, 'ipv6');
  return false;
}

/** Host names that never resolve to a public server. */
const PRIVATE_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/;

/**
 * True when the URL's host may be a public server: IP literals must be public
 * (WHATWG URL already normalises 2130706433, 0x7f.1…), names must be dotted and
 * not a private suffix. Name checks alone are bypassed by DNS: the API resolves.
 */
export function isPublicUrlHost(u: string): boolean {
  let host: string;
  try {
    host = new URL(u).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  if (host.startsWith('[') || isIP(host)) return isPublicIpAddress(host);
  return host.includes('.') && !PRIVATE_NAME.test(host);
}

/**
 * MCP server URL: public HTTPS only (the Anthropic API connects to it). IP
 * literals must be public (WHATWG URL already normalises 2130706433, 0x7f.1…);
 * names must be dotted and not a private suffix. DNS is checked by the API.
 */
export const mcpServerUrlSchema = z
  .url()
  .max(2000)
  .refine((u) => u.startsWith('https://'), { message: 'MCP server must be HTTPS' })
  .refine((u) => isPublicUrlHost(u), { message: 'MCP server must be publicly reachable' });

/** Tool name as the MCP server reports it (and as sent to the Claude API). */
export const MCP_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
