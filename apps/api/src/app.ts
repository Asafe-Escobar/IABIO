import { randomUUID } from 'node:crypto';
import fastifyCors from '@fastify/cors';
import fastifyRateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { AppError, registerErrorHandling } from './errors.js';
import { CENSOR, scrubPii } from '@crm/shared';
import { createOutboxRelay } from './lib/outbox.js';
import { createGatewayClient, type GatewayClient } from './gateway/client.js';
import { gatewayRoutingPublisher } from './gateway/relay.js';
import { markOptedOut, noteRejection, revalidateGatewaySend } from './services/conversations.js';
import { audit } from './services/audit.js';
import { knowledgeIndexPublisher, openaiEmbedderFor, type EmbedderFor } from './services/embeddings.js';
import { loadEncryptionKeys } from '@crm/shared';

declare module 'fastify' {
  interface FastifyInstance {
    mailer: Mailer;
  }
  interface FastifyInstance {
    gateway: GatewayClient;
    embedderFor: EmbedderFor;
  }
}
import type { JobPublisher } from './lib/queue.js';
import { and, eq, platformAdmins, tenants, users } from '@crm/db';
import { authPlugin, type PlatformAdminLookup, type UserLookup } from './plugins/auth.js';
import { realtimePlugin } from './plugins/realtime.js';
import { swaggerPlugin } from './plugins/swagger.js';
import type { ConnectionTester } from './lib/connection-tests.js';
import type { McpClient } from './lib/mcp-client.js';
import type { SandboxRunner } from './services/playground.js';
import type { ClinicalAiRunner, TextAiRunner } from './services/clinical-ai.js';
import type { ExamVisionRunner } from './services/exam-vision.js';
import type { AudioTranscriptionRunner } from './services/audio-transcription.js';
import { registerRoutes } from './routes/index.js';
import { mailerFromConfig, type Mailer } from './lib/mailer.js';
import { healthRoutes, type HealthCheck } from './routes/health.js';

export interface AppDeps {
  config: Config;
  db: Db;
  publisher: JobPublisher;
  /** Extra readiness checks; `redis` comes from the publisher. */
  healthChecks?: Record<string, HealthCheck>;
  logger?: FastifyServerOptions['logger'];
  /** Defaults to reading `users` from `db`. Tests without a database pass a stub. */
  userLookup?: UserLookup;
  /** Connector probes (tests stub the network). */
  connectorProbes?: { tester?: ConnectionTester; mcp?: McpClient };
  /** "Testar o agente" runner (tests stub agent-core). */
  sandboxRunner?: SandboxRunner;
  /** WhatsApp gateway client (tests stub it). */
  gateway?: GatewayClient;
  /** Embedder of the knowledge index (tests: a fake); default OpenAI. */
  embedderFor?: EmbedderFor;
  /** AI clinical analysis runner (tests: a deterministic fake); default uses the tenant's provider. */
  clinicalAi?: ClinicalAiRunner;
  /** Generic text AI runner (data chat, team chat suggestions); tests use a fake. */
  textAi?: TextAiRunner;
  /** AI vision/OCR extraction of attached exams (tests: a deterministic fake). */
  examVision?: ExamVisionRunner;
  /** Clinical voice dictation transcription (tests: a deterministic fake). */
  audioTranscription?: AudioTranscriptionRunner;
  /** Outgoing e-mail (tests: a fake that keeps the messages); default from MAIL_PROVIDER. */
  mailer?: Mailer;
}

/** Current role of an active user of the token's tenant, or null. */
export function createDbUserLookup(db: Db): UserLookup {
  return async (u) => {
    const [row] = await db
      .select({
        id: users.id,
        tenantId: users.tenantId,
        role: users.role,
        active: users.active,
        mustChangePassword: users.mustChangePassword,
        platformAdminId: users.platformAdminId,
        clinicalDirector: users.clinicalDirector,
        patientContactId: users.patientContactId,
        clinicalSpecialty: users.clinicalSpecialty,
        sessionsValidAfter: users.sessionsValidAfter,
        tenantStatus: tenants.status,
      })
      .from(users)
      .innerJoin(tenants, eq(tenants.id, users.tenantId))
      .where(and(eq(users.tenantId, u.tenantId), eq(users.id, u.id)));
    if (!row?.active) return null;
    if (u.platformAdminId) {
      // Super admin inside a tenant: its proxy user, while the admin is active (suspended tenants too).
      if (row.platformAdminId !== u.platformAdminId) return null;
      const admin = await createDbPlatformAdminLookup(db)(u.platformAdminId);
      return admin
        ? { id: row.id, tenantId: row.tenantId, role: 'admin', platformAdminId: u.platformAdminId, mustChangePassword: admin.mustChangePassword, clinicalDirector: false, patientContactId: null }
        : null;
    }
    if (row.platformAdminId) return null; // proxy users never log in by themselves
    if (row.tenantStatus === 'suspended') return 'suspended';
    return {
      id: row.id,
      tenantId: row.tenantId,
      role: row.role,
      mustChangePassword: row.mustChangePassword,
      clinicalDirector: row.clinicalDirector,
      patientContactId: row.patientContactId,
      clinicalSpecialty: row.clinicalSpecialty,
      sessionsValidAfter: row.sessionsValidAfter ? new Date(row.sessionsValidAfter).getTime() : null,
    };
  };
}

export function createDbPlatformAdminLookup(db: Db): PlatformAdminLookup {
  return async (id) => {
    const [row] = await db.select({ active: platformAdmins.active, mustChangePassword: platformAdmins.mustChangePassword }).from(platformAdmins).where(eq(platformAdmins.id, id));
    return row?.active ? { mustChangePassword: row.mustChangePassword } : null;
  };
}

export type App = FastifyInstance;

/** Paths pino must never print (LGPD §11 + secrets). */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-internal-token"]',
  'req.headers["x-hub-signature-256"]',
  'req.headers.cookie',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.temporaryPassword',
  '*.challengeToken',
  '*.accessToken',
  '*.secret',
  '*.otpauthUrl',
  '*.passwordHash',
  '*.token',
  '*.phone',
  '*.phoneE164',
  '*.email',
  '*.text',
  '*.apiKey',
  '*.secrets',
  '*.authorizationToken',
  '*.accessToken',
  '*.refreshToken',
];

/** Capability tokens in paths (invites, anamnesis links) never reach the logs. */
export const maskPathTokens = (path: string) => path.replace(/\/(auth\/invites|public\/anamnesis)\/[^/]+/, '/$1/[token]');

/** Logger options. Overrides (tests) keep the PII scrubber: it cannot be turned off. */
type LoggerOpts = Exclude<FastifyServerOptions['logger'], boolean | undefined>;

export function loggerOptions(config: Config, override?: AppDeps['logger']): LoggerOpts | false {
  if (override === false || (override === undefined && config.NODE_ENV === 'test')) return false;
  const base: LoggerOpts = {
    level: config.LOG_LEVEL,
    redact: { paths: LOG_REDACT_PATHS, censor: CENSOR },
    serializers: {
      // Query strings may carry hub.verify_token and similar secrets: log only the path.
      req: (req: { method?: string; url?: string; id?: string; raw?: { url?: string } }) => ({ id: req.id, method: req.method, path: maskPathTokens((req.url ?? req.raw?.url ?? '').split('?')[0] ?? '') }),
    },
  };
  const extra: LoggerOpts = typeof override === 'object' && override ? override : {};
  return {
    ...base,
    ...extra,
    formatters: { ...extra.formatters, log: (obj: Record<string, unknown>) => scrubPii(obj) as Record<string, unknown> },
  };
}

export async function buildApp(deps: AppDeps) {
  const { config } = deps;

  const app = Fastify({
    logger: loggerOptions(config, deps.logger),
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    },
    // JSON logs: every request line carries request_id (and tenant_id once known, see bindTenantLog).
    requestIdLogLabel: 'request_id',
    bodyLimit: 1_048_576,
    trustProxy: config.TRUST_PROXY,
  }).withTypeProvider<ZodTypeProvider>();

  // Security headers on every response. The API serves JSON only, so the CSP forbids everything
  // (the Swagger UI, outside production, needs its own scripts/styles).
  app.addHook('onSend', async (req, reply, payload) => {
    const docs = (req.routeOptions.url ?? req.url).startsWith('/docs');
    reply.header(
      'content-security-policy',
      docs ? "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'" : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    if (config.NODE_ENV === 'production') reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    return payload;
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);

  // Per-route limits only (login); counters in memory per process.
  await app.register(fastifyRateLimit, {
    global: false,
    errorResponseBuilder: (_req, ctx) =>
      new AppError('RATE_LIMITED', `Muitas tentativas; tente novamente em ${Math.ceil(ctx.ttl / 1000)} s`),
  });
  await app.register(fastifyCors, { origin: config.CORS_ORIGINS.length ? config.CORS_ORIGINS : false, credentials: true, methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] });
  await app.register(swaggerPlugin, { exposeUi: config.NODE_ENV !== 'production' });
  await app.register(authPlugin, {
    jwtSecret: config.JWT_SECRET,
    jwtExpiresIn: config.JWT_EXPIRES_IN,
    internalToken: config.INTERNAL_API_TOKEN,
    userLookup: deps.userLookup ?? createDbUserLookup(deps.db),
    platformAdminLookup: createDbPlatformAdminLookup(deps.db),
  });
  await app.register(realtimePlugin, { corsOrigins: config.CORS_ORIGINS });

  app.decorate('mailer', deps.mailer ?? mailerFromConfig(config, app.log));

  const gateway = deps.gateway ?? createGatewayClient({ baseUrl: config.GATEWAY_URL, token: config.GATEWAY_API_TOKEN });
  app.decorate('gateway', gateway);
  // Inside the relay's transaction: the message change and the outbox row commit together.
  const gatewayPublisher = gatewayRoutingPublisher(deps.publisher, gateway, {
    recheck: (req, tx) => revalidateGatewaySend(tx ?? deps.db, req),
    async blocked(req, reason, tx) {
      const row = await noteRejection(tx ?? deps.db, req.tenantId, req.crmMessageId, { reason }, true);
      if (row) app.realtime.emitToTenant(req.tenantId, 'message.updated', row);
      if (reason === 'opted_out') {
        // Gateway's own opt-out list said no: make the CRM agree (AI stops, panel shows it).
        for (const c of await markOptedOut(tx ?? deps.db, req.tenantId, req.toPhone)) app.realtime.emitToTenant(req.tenantId, 'contact.updated', c);
      }
    },
    async deferred(req, reason, retryAt, tx) {
      await noteRejection(tx ?? deps.db, req.tenantId, req.crmMessageId, { reason, retryAt: retryAt.toISOString() }, false);
    },
  });
  const embedderFor =
    deps.embedderFor ??
    openaiEmbedderFor(
      deps.db,
      loadEncryptionKeys({ INTEGRATIONS_ENCRYPTION_KEY: config.INTEGRATIONS_ENCRYPTION_KEY, INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS: config.INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS }),
      config.OPENAI_API_KEY,
    );
  // Queue `knowledge` is indexed here (chunks + embeddings), also inside the relay's transaction.
  app.decorate('embedderFor', embedderFor);

  // Super admin: every request inside a tenant (proxy user) and on /v1/platform goes to audit_log.
  app.addHook('onResponse', async (req, reply) => {
    const platformAdminId = req.platform?.adminId ?? (req.user as { platformAdminId?: string } | undefined)?.platformAdminId;
    if (!platformAdminId) return;
    const tenantId = req.platform ? req.platform.tenantId : (req.user as { tenantId?: string }).tenantId;
    try {
      await audit(deps.db, {
        platformAdminId,
        tenantId: tenantId ?? null,
        userId: req.platform?.proxyUserId ?? (req.user as { id?: string } | undefined)?.id ?? null,
        action: 'http.request',
        method: req.method,
        path: req.routeOptions.url ?? null,
        statusCode: reply.statusCode,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        metadata: { params: (req.params ?? {}) as Record<string, unknown> },
      });
    } catch (err) {
      req.log.error({ err: err instanceof Error ? err.message : String(err) }, 'audit_log write failed');
    }
  });
  const relayPublisher = knowledgeIndexPublisher(gatewayPublisher, deps.db, embedderFor);
  const outbox = createOutboxRelay({ db: deps.db, publisher: relayPublisher, log: app.log, intervalMs: config.OUTBOX_RELAY_INTERVAL_MS });
  app.decorate('outbox', outbox);
  app.addHook('onReady', async () => outbox.start());
  app.addHook('onClose', async () => outbox.stop());

  await app.register(healthRoutes, {
    checks: { redis: () => deps.publisher.ping(), ...deps.healthChecks },
  });
  await app.register(registerRoutes, { deps });

  return app;
}
