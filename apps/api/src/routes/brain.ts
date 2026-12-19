/**
 * Agent brain in the panel (docs/agent-brain.md): admins and managers only, except reading a
 * contact's memories (any attendant sees it on the lead's card).
 */
import { BRAIN_ENTRY_SOURCES, BRAIN_ENTRY_STATUSES, BRAIN_ENTRY_TYPES, CONTACT_MEMORY_KEY_PATTERN } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { notFound } from '../errors.js';
import {
  agentProfileBody,
  agentProfileVersionDto,
  brainEntryDto,
  brainVersionDto,
  contactMemoryDto,
  idParam,
  learningSettingsDto,
  styleProfileDto,
  styleProfilesDto,
  page,
  pagination,
} from '../schemas.js';
import {
  activateProfileVersion,
  discardProfileCanary,
  getProfileCanary,
  saveProfileCanary,
  answerGap,
  approveEntry,
  deleteMemory,
  discardBrainVersion,
  getActiveProfile,
  getLearning,
  listBrainVersions,
  listEntries,
  listMemories,
  listProfileVersions,
  promoteBrainVersion,
  rejectEntry,
  retireEntry,
  saveProfile,
  setLearning,
  upsertMemories,
} from '../services/brain.js';
import { getContact } from '../services/contacts.js';
import { approveStyleProfile, getStyleProfiles, rejectStyleProfile } from '../services/style.js';
import type { ServiceCtx } from '../services/context.js';
import { runPlayground, type PlaygroundDeps } from '../services/playground.js';
import { SANDBOX_LIMIT } from './conversations.js';
import { authErrors, bearer } from './common.js';

const versionParam = z.object({ version: z.coerce.number().int().min(1) });
const entryResult = z.object({ entry: brainEntryDto, brainVersion: z.number().int().nullable() });
const memoryKey = z.string().regex(CONTACT_MEMORY_KEY_PATTERN, 'key: [a-z0-9_]{1,64}');

export const brainRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; playground: PlaygroundDeps }> = async (app, { ctx, playground }) => {
  const meta = { tags: ['brain'], security: bearer };
  const managers = app.requireRole('admin', 'manager');

  // ------------------------------------------------------------------ profile
  app.get(
    '/brain/profile',
    {
      preHandler: managers,
      schema: { ...meta, description: 'Perfil do negócio e persona ativos (bloco fixo do prompt).', response: { 200: agentProfileVersionDto, ...authErrors } },
    },
    async (req) => {
      const row = await getActiveProfile(ctx.db, req.user.tenantId);
      if (!row) throw notFound('Perfil do agente');
      return row;
    },
  );

  app.put(
    '/brain/profile',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Salva uma nova versão do perfil e a torna ativa (as anteriores ficam no histórico).',
        body: z.object({ profile: agentProfileBody, note: z.string().trim().max(500).optional() }),
        response: { 200: agentProfileVersionDto, ...authErrors },
      },
    },
    async (req) => saveProfile(ctx, req.user.tenantId, req.user.id, req.body.profile, req.body.note),
  );

  app.post(
    '/brain/playground',
    {
      preHandler: [managers, app.rateLimit({ ...SANDBOX_LIMIT, keyGenerator: (req) => `sandbox:${req.user.id}` })],
      schema: {
        ...meta,
        description:
          'Testar o agente: roda um turno real (prompt, ferramentas, revisor) sobre o histórico digitado. Não envia WhatsApp nem grava no CRM; handoff só é informado. A última mensagem precisa ser do lead.',
        body: z.object({
          history: z
            .array(z.object({ role: z.enum(['lead', 'ai']), text: z.string().trim().min(1).max(4000) }))
            .min(1)
            .max(40)
            .refine((h) => h.at(-1)?.role === 'lead', { message: 'a última mensagem precisa ser do lead' }),
          profileVersion: z.number().int().min(1).optional(),
        }),
        response: {
          200: z.object({
            status: z.enum(['replied', 'handoff', 'skipped']),
            skipReason: z.string().optional(),
            replies: z.array(z.string()),
            handoff: z.object({ reason: z.string(), summary: z.string() }).optional(),
            reviewerVerdict: z.string(),
            reviewerReason: z.string().optional(),
            toolCalls: z.array(z.object({ name: z.string(), ok: z.boolean().optional(), latencyMs: z.number().optional() })),
            costUsd: z.number(),
            model: z.string(),
          }),
          ...authErrors,
        },
      },
    },
    async (req) => runPlayground(ctx, playground, req.user.tenantId, req.body),
  );

  app.get(
    '/brain/profile/canary',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Versão do perfil em teste ("Testar com 10%"), ou null.',
        response: { 200: z.object({ canary: z.object({ version: z.number().int(), percent: z.number() }).nullable() }), ...authErrors },
      },
    },
    async (req) => ({ canary: await getProfileCanary(ctx.db, req.user.tenantId) }),
  );

  app.put(
    '/brain/profile/canary',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description:
          'Salva o perfil como versão n+1 em teste numa parte das conversas (padrão 10%). Para virar padrão: POST /brain/profile/versions/{version}/activate.',
        body: z.object({ profile: agentProfileBody, percent: z.number().int().min(1).max(50).default(10), note: z.string().trim().max(500).optional() }),
        response: { 200: agentProfileVersionDto, ...authErrors },
      },
    },
    async (req) => saveProfileCanary(ctx, req.user.tenantId, req.user.id, req.body.profile, req.body.percent, req.body.note),
  );

  app.delete(
    '/brain/profile/canary',
    { preHandler: managers, schema: { ...meta, description: 'Encerra o teste (todas as conversas voltam ao perfil ativo).', response: { 204: z.null(), ...authErrors } } },
    async (req, reply) => {
      await discardProfileCanary(ctx, req.user.tenantId);
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/brain/profile/versions',
    { preHandler: managers, schema: { ...meta, response: { 200: z.object({ items: z.array(agentProfileVersionDto) }), ...authErrors } } },
    async (req) => ({ items: await listProfileVersions(ctx, req.user.tenantId) }),
  );

  app.post(
    '/brain/profile/versions/:version/activate',
    {
      preHandler: managers,
      schema: { ...meta, description: 'Volta para uma versão anterior do perfil.', params: versionParam, response: { 200: agentProfileVersionDto, ...authErrors } },
    },
    async (req) => activateProfileVersion(ctx, req.user.tenantId, req.params.version),
  );

  // ------------------------------------------------------------------ learning
  app.get(
    '/brain/learning',
    { preHandler: managers, schema: { ...meta, response: { 200: learningSettingsDto, ...authErrors } } },
    async (req) => getLearning(ctx.db, req.user.tenantId),
  );

  app.put(
    '/brain/learning',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: '`manual`: tudo passa pelo gestor. `auto`: playbook e exemplo com evidência forte entram sozinhos; fato e lacuna nunca.',
        body: learningSettingsDto,
        response: { 200: learningSettingsDto, ...authErrors },
      },
    },
    async (req) => setLearning(ctx, req.user.tenantId, req.body),
  );

  // ------------------------------------------------------------------ entries
  app.get(
    '/brain/entries',
    {
      preHandler: managers,
      schema: {
        ...meta,
        querystring: pagination.extend({
          type: z.enum(BRAIN_ENTRY_TYPES).optional(),
          status: z.enum(BRAIN_ENTRY_STATUSES).optional(),
          source: z.enum(BRAIN_ENTRY_SOURCES).optional(),
          q: z.string().trim().min(1).max(100).optional(),
        }),
        response: { 200: page(brainEntryDto), ...authErrors },
      },
    },
    async (req) => listEntries(ctx, req.user.tenantId, req.query),
  );

  app.post(
    '/brain/entries/:id/approve',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Aprova uma proposta (gera nova versão do cérebro, em canary). Lacuna não se aprova: responda.',
        params: idParam,
        response: { 200: entryResult, ...authErrors },
      },
    },
    async (req) => approveEntry(ctx, req.user.tenantId, req.params.id, req.user.id),
  );

  // ------------------------------------------------------------------ attendant style
  app.get(
    '/brain/style-profile',
    {
      preHandler: managers,
      schema: { ...meta, description: 'Estilo da atendente aprendido: o ativo e o proposto (aguardando revisão).', response: { 200: styleProfilesDto, ...authErrors } },
    },
    async (req) => getStyleProfiles(ctx.db, req.user.tenantId),
  );

  app.post(
    '/brain/style-profile/:id/approve',
    {
      preHandler: managers,
      schema: { ...meta, description: 'Aprova o estilo proposto: vira o ativo e o anterior é aposentado.', params: idParam, response: { 200: styleProfileDto, ...authErrors } },
    },
    async (req) => approveStyleProfile(ctx, req.user.tenantId, req.params.id, req.user.id),
  );

  app.post(
    '/brain/style-profile/:id/reject',
    {
      preHandler: managers,
      schema: { ...meta, description: 'Recusa o estilo proposto.', params: idParam, response: { 200: styleProfileDto, ...authErrors } },
    },
    async (req) => rejectStyleProfile(ctx, req.user.tenantId, req.params.id),
  );

  app.post(
    '/brain/entries/:id/reject',
    {
      preHandler: managers,
      schema: { ...meta, params: idParam, body: z.object({ reason: z.string().trim().max(500).optional() }).optional(), response: { 200: brainEntryDto, ...authErrors } },
    },
    async (req) => rejectEntry(ctx, req.user.tenantId, req.params.id, req.body?.reason),
  );

  app.post(
    '/brain/entries/:id/retire',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Tira uma entrada aprovada do cérebro (gera nova versão sem ela). O histórico fica.',
        params: idParam,
        body: z.object({ reason: z.string().trim().min(1).max(500) }),
        response: { 200: entryResult, ...authErrors },
      },
    },
    async (req) => retireEntry(ctx, req.user.tenantId, req.params.id, req.user.id, req.body.reason),
  );

  app.post(
    '/brain/entries/:id/answer',
    {
      preHandler: managers,
      schema: {
        ...meta,
        description: 'Responde uma lacuna: vira fato aprovado (escrito por humano) e documento de conhecimento; a lacuna é aposentada.',
        params: idParam,
        body: z.object({ question: z.string().trim().min(1).max(500).optional(), answer: z.string().trim().min(1).max(10_000) }),
        response: {
          200: z.object({ fact: brainEntryDto, gap: brainEntryDto, knowledgeDocId: z.uuid(), brainVersion: z.number().int() }),
          ...authErrors,
        },
      },
    },
    async (req) => answerGap(ctx, req.user.tenantId, req.params.id, req.user.id, req.body),
  );

  // ------------------------------------------------------------------ versions
  app.get(
    '/brain/versions',
    { preHandler: managers, schema: { ...meta, response: { 200: z.object({ items: z.array(brainVersionDto) }), ...authErrors } } },
    async (req) => ({ items: await listBrainVersions(ctx, req.user.tenantId) }),
  );

  app.post(
    '/brain/versions/:version/promote',
    {
      preHandler: managers,
      schema: { ...meta, description: 'Canary vira a versão ativa para 100% das conversas.', params: versionParam, response: { 200: brainVersionDto, ...authErrors } },
    },
    async (req) => promoteBrainVersion(ctx, req.user.tenantId, req.params.version),
  );

  app.post(
    '/brain/versions/:version/discard',
    {
      preHandler: managers,
      schema: { ...meta, description: 'Encerra um canary: as conversas voltam para a versão ativa.', params: versionParam, response: { 200: brainVersionDto, ...authErrors } },
    },
    async (req) => discardBrainVersion(ctx, req.user.tenantId, req.params.version),
  );

  // ------------------------------------------------------------------ contact memories
  const memTags = { tags: ['contacts'], security: bearer };
  app.get(
    '/contacts/:id/memories',
    {
      preHandler: app.authenticate,
      schema: { ...memTags, description: 'O que o agente sabe do lead (ficha).', params: idParam, response: { 200: z.object({ items: z.array(contactMemoryDto) }), ...authErrors } },
    },
    async (req) => {
      await getContact(ctx, req.user.tenantId, req.params.id);
      return { items: await listMemories(ctx.db, req.user.tenantId, req.params.id) };
    },
  );

  app.put(
    '/contacts/:id/memories/:key',
    {
      preHandler: managers,
      schema: {
        ...memTags,
        description: 'Corrige ou acrescenta uma memória (origem humana: o extrator não sobrescreve).',
        params: idParam.extend({ key: memoryKey }),
        body: z.object({ value: z.string().trim().min(1).max(1000) }),
        response: { 200: z.object({ items: z.array(contactMemoryDto) }), ...authErrors },
      },
    },
    async (req) => ({ items: await upsertMemories(ctx, req.user.tenantId, req.params.id, [{ key: req.params.key, value: req.body.value, confidence: 1 }], 'human') }),
  );

  app.delete(
    '/contacts/:id/memories/:key',
    {
      preHandler: managers,
      schema: { ...memTags, params: idParam.extend({ key: memoryKey }), response: { 204: z.null(), ...authErrors } },
    },
    async (req, reply) => {
      await deleteMemory(ctx, req.user.tenantId, req.params.id, req.params.key);
      return reply.status(204).send(null);
    },
  );
};
