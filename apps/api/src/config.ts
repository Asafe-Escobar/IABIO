import { PII_HASH_PEPPER_ENV, assertPiiHashPepper, parseEncryptionKey } from '@crm/shared';
import { z } from 'zod';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalSecret = z.preprocess(emptyToUndefined, z.string().min(1).optional());

const csv = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [])),
);

/**
 * "pageId:tenantId,pageId2:tenantId2" → Map. Used to resolve which tenant owns a Meta page
 * when a leadgen webhook arrives (Meta sends one webhook per app, not per tenant).
 */
const pageTenantMap = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      const map = new Map<string, string>();
      if (!v) return map;
      for (const pair of v.split(',')) {
        const [pageId, tenantId] = pair.split(':').map((s) => s.trim());
        if (!pageId || !tenantId || !z.uuid().safeParse(tenantId).success) {
          ctx.addIssue({ code: 'custom', message: `invalid page:tenant pair "${pair}"` });
          return z.NEVER;
        }
        map.set(pageId, tenantId);
      }
      return map;
    }),
);

export const configSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    API_HOST: z.string().default('0.0.0.0'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    API_PUBLIC_URL: z.preprocess(emptyToUndefined, z.url().optional()),
    CORS_ORIGINS: csv,
    /**
     * Which proxies may set X-Forwarded-For. Default false (trust none). Accepts "true"
     * or a comma-separated list of proxy IPs/CIDRs ("10.0.0.0/8,127.0.0.1").
     */
    TRUST_PROXY: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .optional()
        .transform((v): boolean | string[] => {
          if (!v || v === 'false') return false;
          if (v === 'true') return true;
          return v.split(',').map((s) => s.trim()).filter(Boolean);
        }),
    ),

    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

    JWT_SECRET: z.string().min(1),
    JWT_EXPIRES_IN: z.string().default('12h'),
    INTERNAL_API_TOKEN: z.string().min(1),
    /** WhatsApp gateway (separate service): base URL, our token there, and the secret of its webhooks (HMAC-SHA256). */
    GATEWAY_URL: z.url(),
    GATEWAY_API_TOKEN: z.string().min(16),
    GATEWAY_WEBHOOK_SECRET: z.string().min(16),
    /** HMAC pepper for phone hashes in LGPD erasure records. Required everywhere (fail-fast). */
    PII_HASH_PEPPER: z.string().superRefine((v, ctx) => {
      try {
        assertPiiHashPepper(v);
      } catch {
        ctx.addIssue({ code: 'custom', message: `${PII_HASH_PEPPER_ENV} must be set (>= 32 chars)` });
      }
    }),
    /** AES-256-GCM key for connector secrets (32 bytes, base64 or hex). Required (fail-fast). */
    INTEGRATIONS_ENCRYPTION_KEY: z.string().superRefine((v, ctx) => {
      try {
        parseEncryptionKey(v);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'INTEGRATIONS_ENCRYPTION_KEY must be 32 bytes (base64 44 chars or hex 64 chars)' });
      }
    }),
    /** Previous key during rotation (decrypt only). */
    INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .superRefine((v, ctx) => {
          try {
            parseEncryptionKey(v, 'INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS');
          } catch {
            ctx.addIssue({ code: 'custom', message: 'INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS must be 32 bytes (base64 or hex)' });
          }
        })
        .optional(),
    ),
    /** Background outbox relay poll interval (ms); 0 = only the post-commit flush. */
    OUTBOX_RELAY_INTERVAL_MS: z.coerce.number().int().min(0).default(1_000),

    META_APP_SECRET: optionalSecret,
    META_VERIFY_TOKEN: optionalSecret,
    META_PAGE_TENANTS: pageTenantMap,
    /** Page access token for the Graph API (fetches the answers of a Meta lead form). */
    META_PAGE_ACCESS_TOKEN: optionalSecret,
    META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v21.0'),
    /** Platform Anthropic key: only used by "Testar conexão" when a tenant uses the platform key. */
    ANTHROPIC_API_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    /** Default AI provider of tenants that did not choose one (tenants.agent_config.aiProvider). */
    AI_PROVIDER: z.enum(['openai', 'anthropic']).default('openai'),
    /** Platform OpenAI key: embeddings (knowledge index) and tenants on the platform key. */
    OPENAI_API_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    /** Platform Voyage key (knowledge search in "Testar o agente") when the tenant has none. */
    VOYAGE_API_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    /** Master secret; each tenant's key is derived from it (see googleLeadFormKey). */
    GOOGLE_LEADFORM_KEY: optionalSecret,
    /**
     * Optional allowlist (IPs/CIDRs, comma-separated) for /internal. Defense in depth on top of
     * INTERNAL_API_TOKEN and the private network; empty = token only. Checked against the TCP
     * peer address (never X-Forwarded-For), so list the proxy/sidecar address if one sits in front.
     */
    INTERNAL_ALLOWED_CIDRS: csv,
    /** Run the queue workers (lead forms) inside the API process. */
    RUN_WORKERS: z.preprocess(emptyToUndefined, z.stringbool().default(true)),
    /**
     * Single-tenant phase only: tenant for webhooks when META_PAGE_TENANTS is empty.
     * Once the map has entries, unknown pages are dropped, never sent to this tenant.
     */
    DEFAULT_TENANT_ID: z.preprocess(emptyToUndefined, z.uuid().optional()),

    /** Front base URL for e-mail links (reset password, accept invite). */
    APP_URL: z.preprocess(emptyToUndefined, z.url().default('http://localhost:5173')),
    /** E-mail: resend (default in production), smtp, or log (dev only: prints that a mail was sent, never the link). */
    MAIL_PROVIDER: z.enum(['resend', 'smtp', 'log']).default('log'),
    MAIL_FROM: z.preprocess(emptyToUndefined, z.string().min(3).default('IABIO <no-reply@localhost>')),
    RESEND_API_KEY: optionalSecret,
    /** smtp://user:pass@host:587 or smtps://... */
    SMTP_URL: optionalSecret,
  })
  .superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV !== 'production') return;
    if (cfg.META_APP_SECRET && cfg.META_PAGE_TENANTS.size === 0 && !cfg.DEFAULT_TENANT_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['META_PAGE_TENANTS'],
        message: 'with META_APP_SECRET set, map pages to tenants or set DEFAULT_TENANT_ID (leads would be lost)',
      });
    }
    if (cfg.MAIL_PROVIDER === 'log') ctx.addIssue({ code: 'custom', path: ['MAIL_PROVIDER'], message: 'use resend or smtp in production' });
    if (cfg.MAIL_PROVIDER === 'resend' && !cfg.RESEND_API_KEY) ctx.addIssue({ code: 'custom', path: ['RESEND_API_KEY'], message: 'required with MAIL_PROVIDER=resend' });
    if (cfg.MAIL_PROVIDER === 'smtp' && !cfg.SMTP_URL) ctx.addIssue({ code: 'custom', path: ['SMTP_URL'], message: 'required with MAIL_PROVIDER=smtp' });
    for (const key of ['JWT_SECRET', 'INTERNAL_API_TOKEN', 'GATEWAY_API_TOKEN', 'GATEWAY_WEBHOOK_SECRET'] as const) {
      const value = cfg[key];
      if (value.length < 32 || value === 'change-me') {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must be at least 32 chars in production' });
      }
    }
  });

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    // Never echo values: they may be secrets.
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
  }
  return parsed.data;
}
