import { randomUUID } from 'node:crypto';
import fastifyCors from '@fastify/cors';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { registerErrorHandling } from './errors.js';
import type { JobPublisher } from './lib/queue.js';
import { authPlugin } from './plugins/auth.js';
import { realtimePlugin } from './plugins/realtime.js';
import { swaggerPlugin } from './plugins/swagger.js';
import { registerRoutes } from './routes/index.js';
import { healthRoutes, type HealthCheck } from './routes/health.js';

export interface AppDeps {
  config: Config;
  db: Db;
  publisher: JobPublisher;
  /** Extra readiness checks; `redis` comes from the publisher. */
  healthChecks?: Record<string, HealthCheck>;
  logger?: FastifyServerOptions['logger'];
}

export type App = FastifyInstance;

/** Paths pino must never print (LGPD §11 + secrets). */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-internal-token"]',
  'req.headers["x-hub-signature-256"]',
  'req.headers.cookie',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.phone',
  '*.phoneE164',
  '*.email',
  '*.text',
];

export async function buildApp(deps: AppDeps) {
  const { config } = deps;
  const loggerOpt =
    deps.logger ??
    (config.NODE_ENV === 'test'
      ? false
      : {
          level: config.LOG_LEVEL,
          redact: { paths: LOG_REDACT_PATHS, censor: '[redacted]' },
          serializers: {
            // Query strings may carry hub.verify_token and similar secrets: log only the path.
            req: (req: { method: string; url: string; id: string }) => ({ id: req.id, method: req.method, path: req.url.split('?')[0] }),
          },
        });

  const app = Fastify({
    logger: loggerOpt,
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    },
    bodyLimit: 1_048_576,
    trustProxy: true,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);

  await app.register(fastifyCors, { origin: config.CORS_ORIGINS.length ? config.CORS_ORIGINS : false, credentials: true });
  await app.register(swaggerPlugin, { exposeUi: config.NODE_ENV !== 'production' });
  await app.register(authPlugin, {
    jwtSecret: config.JWT_SECRET,
    jwtExpiresIn: config.JWT_EXPIRES_IN,
    internalToken: config.INTERNAL_API_TOKEN,
  });
  await app.register(realtimePlugin, { corsOrigins: config.CORS_ORIGINS });

  await app.register(healthRoutes, {
    checks: { redis: () => deps.publisher.ping(), ...deps.healthChecks },
  });
  await app.register(registerRoutes, { deps });

  return app;
}
