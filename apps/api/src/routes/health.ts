import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

export type HealthCheck = () => Promise<boolean>;

const CHECK_TIMEOUT_MS = 1_500;

async function runCheck(check: HealthCheck): Promise<'ok' | 'fail'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CHECK_TIMEOUT_MS);
  });
  try {
    return (await Promise.race([check().catch(() => false), timeout])) ? 'ok' : 'fail';
  } finally {
    clearTimeout(timer);
  }
}

const healthResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  uptimeSeconds: z.number(),
  checks: z.record(z.string(), z.enum(['ok', 'fail'])),
});

export const healthRoutes: FastifyPluginAsyncZod<{ checks: Record<string, HealthCheck> }> = async (app, opts) => {
  /** Liveness: the process answers. */
  app.get('/health/live', { schema: { tags: ['health'], response: { 200: z.object({ status: z.literal('ok') }) } } }, async () => ({
    status: 'ok' as const,
  }));

  /** Readiness: dependencies (Postgres, Redis) answer. 503 when any fails. */
  app.get(
    '/health',
    { schema: { tags: ['health'], response: { 200: healthResponse, 503: healthResponse } } },
    async (_req, reply) => {
      const entries = await Promise.all(Object.entries(opts.checks).map(async ([name, fn]) => [name, await runCheck(fn)] as const));
      const checks = Object.fromEntries(entries);
      const ok = entries.every(([, v]) => v === 'ok');
      return reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', uptimeSeconds: Math.round(process.uptime()), checks });
    },
  );
};
