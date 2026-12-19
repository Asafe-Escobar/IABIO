import { INTEGRATION_PROVIDERS, MCP_TOOL_MODES, mcpServerUrlSchema } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Config } from '../config.js';
import { AppError, errorResponseSchema } from '../errors.js';
import { googleLeadFormKey } from '../lib/signatures.js';
import { integrationDto, mcpServerDto } from '../schemas.js';
import {
  createMcpServer,
  deleteIntegration,
  deleteMcpServer,
  discoverMcpTools,
  listIntegrations,
  listMcpServers,
  saveIntegration,
  testIntegration,
  testMcpServer,
  updateMcpServer,
  updateMcpTool,
  type ConnectorDeps,
} from '../services/connectors.js';
import type { ServiceCtx } from '../services/context.js';
import { accessClient, authErrors, bearer } from './common.js';

const providerParam = z.object({ provider: z.enum(INTEGRATION_PROVIDERS) });
const serverParam = z.object({ id: z.uuid() });
const toolParam = z.object({ id: z.uuid(), toolId: z.uuid() });
const secretValue = z.string().max(8192);
const mcpName = z.string().trim().min(1).max(100);
const mcpDescription = z.string().trim().max(2000);

/**
 * Connectors (admin only). Secrets go in, never out: responses carry `last4` and the
 * change date. Every change and test writes access_logs.
 */
export const integrationRoutes: FastifyPluginAsyncZod<{ config: Config; ctx: ServiceCtx; connectors: ConnectorDeps }> = async (
  app,
  { config, ctx, connectors },
) => {
  const admin = app.requireRole('admin');
  const meta = { tags: ['integrations'], security: bearer };

  app.get(
    '/integrations/google-lead-form',
    {
      preHandler: admin,
      schema: {
        tags: ['integrations'],
        security: bearer,
        description: 'Caminho do webhook e chave (`google_key`) deste tenant para cadastrar no formulário de lead do Google Ads.',
        response: { 200: z.object({ webhookPath: z.string(), key: z.string() }), ...authErrors, 503: errorResponseSchema },
      },
    },
    async (req) => {
      if (!config.GOOGLE_LEADFORM_KEY) throw new AppError('SERVICE_UNAVAILABLE', 'Webhook do Google não configurado');
      const { tenantId } = req.user;
      return { webhookPath: `/webhooks/google/lead-form/${tenantId}`, key: googleLeadFormKey(config.GOOGLE_LEADFORM_KEY, tenantId) };
    },
  );

  // ------------------------------------------------------------------ connectors
  app.get(
    '/integrations',
    {
      preHandler: admin,
      schema: { ...meta, description: 'Todos os conectores com config não secreta e dicas das credenciais (últimos 4 caracteres).', response: { 200: z.object({ items: z.array(integrationDto) }), ...authErrors } },
    },
    async (req) => ({ items: await listIntegrations(ctx.db, req.user.tenantId) }),
  );

  app.put(
    '/integrations/:provider',
    {
      preHandler: admin,
      schema: {
        ...meta,
        description:
          'Cria/atualiza um conector. `config` é mesclada com a atual; em `secrets`, um valor troca a credencial, `null` remove e chave ausente mantém. Credencial ou config nova zera o resultado do teste.',
        params: providerParam,
        body: z.object({
          enabled: z.boolean().optional(),
          config: z.record(z.string(), z.unknown()).optional(),
          secrets: z.record(z.string(), secretValue.nullable()).optional(),
        }),
        response: { 200: integrationDto, ...authErrors },
      },
    },
    async (req) => saveIntegration(ctx, connectors, req.user.tenantId, req.params.provider, req.body, accessClient(req)),
  );

  app.delete(
    '/integrations/:provider',
    { preHandler: admin, schema: { ...meta, description: 'Remove o conector e suas credenciais.', params: providerParam, response: { 204: z.null(), ...authErrors } } },
    async (req, reply) => {
      await deleteIntegration(ctx, req.user.tenantId, req.params.provider, accessClient(req));
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/integrations/:provider/test',
    {
      preHandler: admin,
      schema: {
        ...meta,
        description: 'Testar conexão: chamada mínima ao provedor; o resultado (ok/erro, quando) fica gravado no conector.',
        params: providerParam,
        response: { 200: integrationDto, ...authErrors },
      },
    },
    async (req) => testIntegration(ctx, connectors, req.user.tenantId, req.params.provider, accessClient(req)),
  );

  // ------------------------------------------------------------------ MCP servers
  const mcpMeta = { tags: ['mcp'], security: bearer };

  app.get(
    '/mcp-servers',
    { preHandler: admin, schema: { ...mcpMeta, description: 'Servidores MCP com suas ferramentas.', response: { 200: z.object({ items: z.array(mcpServerDto) }), ...authErrors } } },
    async (req) => ({ items: await listMcpServers(ctx.db, req.user.tenantId) }),
  );

  app.post(
    '/mcp-servers',
    {
      preHandler: admin,
      schema: {
        ...mcpMeta,
        description: 'Cadastra um servidor MCP (HTTPS público). Começa desligado; descubra as ferramentas e ligue uma a uma.',
        body: z.object({ name: mcpName, url: mcpServerUrlSchema, description: mcpDescription.nullish(), token: secretValue.nullish() }),
        response: { 201: mcpServerDto, ...authErrors },
      },
    },
    async (req, reply) => reply.code(201).send(await createMcpServer(ctx, connectors, req.user.tenantId, req.body, accessClient(req))),
  );

  app.patch(
    '/mcp-servers/:id',
    {
      preHandler: admin,
      schema: {
        ...mcpMeta,
        description: 'Altera o servidor. `token: null` remove o token. Trocar a URL desliga e marca como indisponíveis todas as ferramentas.',
        params: serverParam,
        body: z.object({
          name: mcpName.optional(),
          url: mcpServerUrlSchema.optional(),
          description: mcpDescription.nullish(),
          token: secretValue.nullish(),
          enabled: z.boolean().optional(),
        }),
        response: { 200: mcpServerDto, ...authErrors },
      },
    },
    async (req) => updateMcpServer(ctx, connectors, req.user.tenantId, req.params.id, req.body, accessClient(req)),
  );

  app.delete(
    '/mcp-servers/:id',
    { preHandler: admin, schema: { ...mcpMeta, description: 'Remove o servidor e suas ferramentas.', params: serverParam, response: { 204: z.null(), ...authErrors } } },
    async (req, reply) => {
      await deleteMcpServer(ctx, req.user.tenantId, req.params.id, accessClient(req));
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/mcp-servers/:id/test',
    {
      preHandler: admin,
      schema: { ...mcpMeta, description: 'Testar conexão (initialize + tools/list); não muda as ferramentas.', params: serverParam, response: { 200: mcpServerDto, ...authErrors } },
    },
    async (req) => testMcpServer(ctx, connectors, req.user.tenantId, req.params.id, accessClient(req)),
  );

  app.post(
    '/mcp-servers/:id/discover',
    {
      preHandler: admin,
      schema: {
        ...mcpMeta,
        description:
          'Descobre as ferramentas. Novas entram desligadas em modo `action`; se a descrição ou o schema mudou, a ferramenta volta a ficar desligada; as que sumiram ficam indisponíveis. 422 se o servidor não responder.',
        params: serverParam,
        response: {
          200: z.object({ server: mcpServerDto, added: z.number().int(), changed: z.number().int(), removed: z.number().int() }),
          ...authErrors,
        },
      },
    },
    async (req) => discoverMcpTools(ctx, connectors, req.user.tenantId, req.params.id, accessClient(req)),
  );

  app.patch(
    '/mcp-servers/:id/tools/:toolId',
    {
      preHandler: admin,
      schema: {
        ...mcpMeta,
        description: 'Liga/desliga uma ferramenta e escolhe o modo (`read` consulta; `action` tem efeito e passa pelo revisor). 409 para ligar ferramenta indisponível.',
        params: toolParam,
        body: z.object({ enabled: z.boolean().optional(), mode: z.enum(MCP_TOOL_MODES).optional() }),
        response: { 200: mcpServerDto, ...authErrors },
      },
    },
    async (req) => updateMcpTool(ctx, req.user.tenantId, req.params.id, req.params.toolId, req.body, accessClient(req)),
  );
};
