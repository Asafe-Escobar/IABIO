import { OWNER_TYPES, PIPELINE_STAGES } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParam, opportunityDetailDto, opportunityDto,
  opportunityListItemDto,
  pipelineStatsDto, page, pagination, qualificationDto, reasonText } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import {
  changeStage,
  getOpportunityDetail,
  listOpportunities,
  opportunityStats,
  listQualifications,
  getOpportunity,
  updateOpportunity,
  upsertQualification,
} from '../services/opportunities.js';
import { authErrors, bearer } from './common.js';

export const qualificationField = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{0,49}$/, 'use snake_case, ex.: budget');

export const opportunityRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const meta = { tags: ['opportunities'], security: bearer };

  app.get(
    '/opportunities',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        querystring: pagination.extend({
          stage: z.enum(PIPELINE_STAGES).optional(),
          contactId: z.uuid().optional(),
          ownerUserId: z.uuid().optional(),
          ownerType: z.enum(OWNER_TYPES).optional(),
          campaign: z.string().trim().min(1).max(200).optional(),
        }),
        response: { 200: page(opportunityListItemDto), ...authErrors },
      },
    },
    async (req) => listOpportunities(ctx, req.user.tenantId, req.query),
  );

  app.get(
    '/opportunities/stats',
    {
      preHandler: app.authenticate,
      schema: { ...meta, description: 'Indicadores do pipeline no dia (fuso do tenant).', response: { 200: pipelineStatsDto, ...authErrors } },
    },
    async (req) => opportunityStats(ctx, req.user.tenantId),
  );

  app.get(
    '/opportunities/:id',
    {
      preHandler: app.authenticate,
      schema: { ...meta, description: 'Oportunidade com contato, atribuição (imutável) e qualificações.', params: idParam, response: { 200: opportunityDetailDto, ...authErrors } },
    },
    async (req) => getOpportunityDetail(ctx, req.user.tenantId, req.params.id),
  );

  app.patch(
    '/opportunities/:id/stage',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        description: 'Troca de etapa. LOST e DISQUALIFIED exigem `reason`.',
        params: idParam,
        body: z
          .object({ stage: z.enum(PIPELINE_STAGES), reason: reasonText.optional() })
          .refine((b) => !['LOST', 'DISQUALIFIED'].includes(b.stage) || !!b.reason, { message: 'reason é obrigatório para LOST/DISQUALIFIED', path: ['reason'] }),
        response: { 200: opportunityDto, ...authErrors },
      },
    },
    async (req) => changeStage(ctx, req.user.tenantId, req.params.id, req.body, { type: 'human', userId: req.user.id, role: req.user.role }),
  );

  app.patch(
    '/opportunities/:id',
    {
      preHandler: app.requireRole('admin', 'manager'),
      schema: {
        ...meta,
        description: 'Valor, score e dono. A atribuição não é editável.',
        params: idParam,
        body: z
          .object({
            estimatedValue: z.number().nonnegative().max(1e12).nullable().optional(),
            score: z.number().int().min(0).max(100).optional(),
            ownerUserId: z.uuid().nullable().optional(),
          })
          .strict(),
        response: { 200: opportunityDto, ...authErrors },
      },
    },
    async (req) => updateOpportunity(ctx, req.user.tenantId, req.params.id, req.body),
  );

  app.get(
    '/opportunities/:id/qualifications',
    { preHandler: app.authenticate, schema: { ...meta, params: idParam, response: { 200: z.object({ items: z.array(qualificationDto) }), ...authErrors } } },
    async (req) => {
      await getOpportunity(ctx, req.user.tenantId, req.params.id);
      return { items: await listQualifications(ctx, req.user.tenantId, req.params.id) };
    },
  );

  app.put(
    '/opportunities/:id/qualifications/:field',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        params: idParam.extend({ field: qualificationField }),
        body: z.object({ value: z.string().trim().min(1).max(1000), confidence: z.number().min(0).max(1).optional() }),
        response: { 200: qualificationDto, ...authErrors },
      },
    },
    async (req) => upsertQualification(ctx, req.user.tenantId, req.params.id, { field: req.params.field, ...req.body }),
  );
};
