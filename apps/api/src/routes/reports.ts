import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { reportOverviewSchema, parseReportRange, reportOverview } from '../services/reports.js';
import type { ServiceCtx } from '../services/context.js';
import { authErrors, bearer } from './common.js';

export const reportRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  app.get(
    '/reports/overview',
    {
      preHandler: [app.authenticate, app.requireRole('admin', 'manager')],
      schema: {
        tags: ['reports'],
        security: bearer,
        description:
          'Relatório do período: conversas, mensagens (recebidas, enviadas por status, falhas, bloqueios), contatos novos e opt-outs, pipeline por etapa, handoffs e uso/custo de IA. from/to em ISO 8601; padrão últimos 30 dias; máximo 366 dias.',
        querystring: z.object({
          from: z.iso.datetime({ offset: true }).optional(),
          to: z.iso.datetime({ offset: true }).optional(),
        }),
        response: { 200: reportOverviewSchema, ...authErrors },
      },
    },
    async (req) => reportOverview(ctx.db, req.user.tenantId, parseReportRange(req.query)),
  );
};
