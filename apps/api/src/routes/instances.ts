import { HEALTH_ACTIONS, HEALTH_SIGNALS, INSTANCE_STATUSES } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParam } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { instancesSummary, listHealthEvents, listInstances, setInstancePause } from '../services/instances.js';
import { authErrors, bearer } from './common.js';

const instanceHealthDto = z
  .object({
    id: z.uuid(),
    /** reserve = not on the gateway; braked = throttled by the Number Guard; ramp = below the last tier. */
    healthStatus: z.enum(['healthy', 'braked', 'ramp', 'paused', 'reserve']),
    label: z.string().nullable(),
    phone: z.string().nullable(),
    status: z.enum(INSTANCE_STATUSES),
    connectedSince: z.date().nullable(),
    daysConnected: z.number().int(),
    ramp: z.object({
      /** Index in `rampTiers`; -1 when not connected. */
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

/** "Saúde dos números" (admin and manager; pause/resume admin). */
export const instanceRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const meta = { tags: ['instances'], security: bearer };
  const managers = app.requireRole('admin', 'manager');
  const admin = app.requireRole('admin');

  app.get(
    '/instances',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Números com rampa atual (regras de @crm/shared), sinais das últimas 24 h e resumo da página (inclui a tabela da rampa).',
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
    async (req) => {
      const [items, summary] = await Promise.all([listInstances(ctx.db, req.user.tenantId), instancesSummary(ctx.db, req.user.tenantId)]);
      return { items, summary };
    },
  );

  app.get(
    '/instances/events',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Eventos do Number Guard, mais recentes primeiro.',
        querystring: z.object({
          instanceId: z.uuid().optional(),
          hours: z.coerce.number().int().min(1).max(24 * 90).default(24),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: z.object({ items: z.array(healthEventDto) }), ...authErrors },
      },
    },
    async (req) => ({ items: await listHealthEvents(ctx.db, req.user.tenantId, req.query) }),
  );

  app.post(
    '/instances/:id/pause',
    {
      preHandler: admin,
      schema: {
        ...meta,
        description: 'Pausa o envio do número (padrão 24 h). O gateway respeita `sendingPausedUntil`.',
        params: idParam,
        body: z.object({ minutes: z.number().int().min(1).max(60 * 24 * 30).default(60 * 24) }).default({ minutes: 60 * 24 }),
        response: { 204: z.null(), ...authErrors },
      },
    },
    async (req, reply) => {
      await setInstancePause(ctx, req.user.tenantId, req.params.id, new Date(Date.now() + req.body.minutes * 60_000));
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/instances/:id/resume',
    { preHandler: admin, schema: { ...meta, description: 'Retoma o envio do número.', params: idParam, response: { 204: z.null(), ...authErrors } } },
    async (req, reply) => {
      await setInstancePause(ctx, req.user.tenantId, req.params.id, null);
      return reply.code(204).send(null);
    },
  );
};
