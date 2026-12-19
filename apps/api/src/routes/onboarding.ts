import { BUSINESS_SEGMENTS, getOnboardingForm } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { aiSettingsDto,
  handoffTriggersDto, formDefinitionDto, onboardingAnswersBody, onboardingStateDto, onboardingSubmissionDto, onboardingSubmissionSummaryDto } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import {
  getAiSettings,
  getOnboardingState,
  getSubmissionByVersion,
  listSubmissions,
  saveDraft,
  setAiEnabled,
  submitOnboarding,
} from '../services/onboarding.js';
import { accessClient, authErrors, bearer } from './common.js';

/** Brain onboarding form (admin and manager) and the AI switch (admin). */
export const onboardingRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const meta = { tags: ['onboarding'], security: bearer };
  const managers = app.requireRole('admin', 'manager');
  const admin = app.requireRole('admin');

  app.get(
    '/onboarding/form',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Definição versionada do formulário (seções comuns + bloco do segmento). O painel desenha o formulário a partir dela.',
        querystring: z.object({ segment: z.enum(BUSINESS_SEGMENTS).default('generic') }),
        response: { 200: formDefinitionDto, ...authErrors },
      },
    },
    // readonly arrays in @crm/shared; same shape as the DTO
    async (req) => getOnboardingForm(req.query.segment) as unknown as z.infer<typeof formDefinitionDto>,
  );

  app.get(
    '/onboarding',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Estado do formulário: rascunho, último envio, progresso, o que falta e se a IA está ligada.',
        response: { 200: onboardingStateDto, ...authErrors },
      },
    },
    async (req) => getOnboardingState(ctx.db, req.user.tenantId),
  );

  app.put(
    '/onboarding/draft',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Salva o rascunho (autosave). Respostas parciais são aceitas; formato e chaves são conferidos.',
        body: z.object({ answers: onboardingAnswersBody }),
        response: { 200: onboardingSubmissionDto, ...authErrors },
      },
    },
    async (req) => saveDraft(ctx, req.user.tenantId, req.body.answers, accessClient(req)),
  );

  app.post(
    '/onboarding/submit',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description:
          'Envia o rascunho (ou as respostas do corpo) como nova versão. 400 com `details` lista as respostas obrigatórias que faltam. Dispara o job que gera perfil e fatos.',
        body: z.object({ answers: onboardingAnswersBody.optional() }).default({}),
        response: { 201: onboardingSubmissionDto, ...authErrors },
      },
    },
    async (req, reply) => reply.code(201).send(await submitOnboarding(ctx, req.user.tenantId, accessClient(req), req.body.answers)),
  );

  app.get(
    '/onboarding/submissions',
    {
      preHandler: managers,
      schema: { ...meta, description: 'Histórico de envios (sem as respostas).', response: { 200: z.object({ items: z.array(onboardingSubmissionSummaryDto) }), ...authErrors } },
    },
    async (req) => ({ items: await listSubmissions(ctx.db, req.user.tenantId) }),
  );

  app.get(
    '/onboarding/submissions/:version',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Um envio com as respostas.',
        params: z.object({ version: z.coerce.number().int().min(1) }),
        response: { 200: onboardingSubmissionDto, ...authErrors },
      },
    },
    async (req) => getSubmissionByVersion(ctx.db, req.user.tenantId, req.params.version),
  );

  // ------------------------------------------------------------------ AI switch
  app.get(
    '/settings/ai',
    {
      preHandler: app.authenticate,
      schema: {
        tags: ['settings'],
        security: bearer,
        description: 'Se a IA responde os leads, score mínimo e gatilhos de transferência (leitura para qualquer usuário; alterar só admin).',
        response: { 200: aiSettingsDto, ...authErrors },
      },
    },
    async (req) => getAiSettings(ctx.db, req.user.tenantId),
  );

  app.put(
    '/settings/ai',
    {
      preHandler: admin,
      schema: {
        tags: ['settings'],
        security: bearer,
        description:
          'Liga/desliga a IA, escolhe o provedor (openai|anthropic; null = padrão da plataforma), define o score mínimo e os gatilhos de transferência ao atendente (admin; gatilhos parciais são mesclados). Ligar exige o formulário do cérebro enviado: 409 sem ele.',
        body: z.object({
          enabled: z.boolean().optional(),
          handoffThreshold: z.number().int().min(0).max(100).optional(),
          handoffTriggers: handoffTriggersDto.partial().optional(),
          /** null = back to the platform default. */
          aiProvider: z.enum(['openai', 'anthropic']).nullable().optional(),
        }),
        response: { 200: aiSettingsDto, ...authErrors },
      },
    },
    async (req) => setAiEnabled(ctx, req.user.tenantId, req.body, accessClient(req)),
  );
};
