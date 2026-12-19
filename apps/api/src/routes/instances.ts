import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { HEALTH_ACTIONS, HEALTH_SIGNALS, INSTANCE_STATUSES } from '../gateway/contract/index.js';
import type { ServiceCtx } from '../services/context.js';
import { listHealthEvents, listInstances, setInstancePaused } from '../services/instances.js';
import { authErrors, bearer } from './common.js';

const instanceHealthDto = z
  .object({
    id: z.uuid(),
    /** reserve = not connected; braked = throttled by the Number Guard; ramp = below the last tier. */
    healthStatus: z.enum(['healthy', 'braked', 'ramp', 'paused', 'reserve']),
    label: z.string().nullable(),
    phone: z.string().nullable(),
    status: z.enum(INSTANCE_STATUSES),
    connectedSince: z.date().nullable(),
    daysConnected: z.number().int(),
    ramp: z.object({
      tierIndex: z.number().int(),
      maxNewConversationsPerDay: z.number().int(),
      maxMessagesPerMinute: z.number().int(),
      /** < 1 when the Number Guard braked the number. */
      throttleFactor: z.number(),
      throttledToZero: z.boolean(),
    }),
    newConversationsToday: z.number().int(),
    unansweredRate24h: z.number().nullable(),
    optOutRate24h: z.number().nullable(),
    sendingPausedUntil: z.date().nullable(),
    followupsPaused: z.boolean(),
    recentAlerts: z.boolean(),
  })
  .meta({ id: 'InstanceHealth' });

const healthEventDto = z
  .object({
    id: z.uuid(),
    instanceId: z.uuid(),
    instanceLabel: z.string().nullable(),
    signal: z.enum(HEALTH_SIGNALS),
    value: z.number().nullable(),
    threshold: z.number().nullable(),
    actionTaken: z.enum(HEALTH_ACTIONS),
    details: z.record(z.string(), z.unknown()).nullable(),
    createdAt: z.date(),
  })
  .meta({ id: 'InstanceHealthEvent' });

const instanceParam = z.object({ id: z.uuid() });

/** "Saúde dos números", read from the WhatsApp gateway (admin and manager; pause/resume admin). */
export const instanceRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const meta = { tags: ['instances'], security: bearer };
  const managers = app.requireRole('admin', 'manager');
  const admin = app.requireRole('admin');
  const gw = app.gateway;

  app.get(
    '/instances',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description:
          'Números lidos do gateway (cache de 15 s; cópia antiga se o gateway cair, 503 sem cópia): rampa, status, sinais das últimas 24 h, totais e tabela da rampa.',
        response: {
          200: z.object({
            items: z.array(instanceHealthDto),
            summary: z.object({
              connected: z.number().int(),
              reserves: z.number().int(),
              pausedByGuard90d: z.number().int(),
              messagesSentToday: z.number().int(),
              rampTiers: z.array(z.object({ fromDay: z.number().int(), maxNewConversationsPerDay: z.number().int(), maxMessagesPerMinute: z.number().int() })),
            }),
          }),
          ...authErrors,
        },
      },
    },
    async (req) => listInstances(ctx.db, gw, req.user.tenantId),
  );

  app.get(
    '/instances/events',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Eventos do Number Guard (do gateway), mais recentes primeiro.',
        querystring: z.object({
          instanceId: z.uuid().optional(),
          hours: z.coerce.number().int().min(1).max(24 * 90).default(24),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: z.object({ items: z.array(healthEventDto) }), ...authErrors },
      },
    },
    async (req) => ({ items: await listHealthEvents(ctx.db, gw, req.user.tenantId, req.query) }),
  );

  for (const [action, paused] of [['pause', true], ['resume', false]] as const) {
    app.post(
      `/instances/:id/${action}`,
      {
        preHandler: admin,
        schema: {
          ...meta,
          description: paused ? 'Pausa o envio do número no gateway (até retomar).' : 'Retoma o envio do número.',
          params: instanceParam,
          response: { 204: z.null(), ...authErrors },
        },
      },
      async (req, reply) => {
        await setInstancePaused(gw, req.user.tenantId, req.params.id, paused);
        return reply.code(204).send(null);
      },
    );
  }
};
