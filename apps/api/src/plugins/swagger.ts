import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import fp from 'fastify-plugin';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';

export const swaggerPlugin = fp<{ exposeUi: boolean }>(
  async (app, opts) => {
    await app.register(fastifySwagger, {
      openapi: {
        openapi: '3.1.0',
        info: { title: 'CRM WhatsApp API', version: '0.1.0', description: 'API do CRM com agente de IA de pré-atendimento.' },
        tags: [
          { name: 'health' },
          { name: 'auth' },
          { name: 'contacts' },
          { name: 'opportunities' },
          { name: 'conversations' },
          { name: 'handoffs' },
          { name: 'knowledge' },
          { name: 'users' },
          { name: 'brain', description: 'Cérebro do agente: perfil, persona, aprendizado (admin/gestor)' },
          { name: 'integrations', description: 'Conectores do tenant (admin): credenciais mascaradas, testar conexão' },
          { name: 'mcp', description: 'Servidores MCP e suas ferramentas (admin)' },
          { name: 'onboarding', description: 'Formulário do cérebro (admin/gestor)' },
          { name: 'settings', description: 'Ligar/desligar a IA' },
          { name: 'instances', description: 'Saúde dos números (Number Guard)' },
          { name: 'webhooks', description: 'Entrada de leads de formulário (Meta / Google)' },
          { name: 'internal', description: 'Somente rede interna; auth por INTERNAL_API_TOKEN' },
        ],
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
            internalToken: { type: 'http', scheme: 'bearer', description: 'INTERNAL_API_TOKEN' },
          },
        },
      },
      transform: jsonSchemaTransform,
      transformObject: jsonSchemaTransformObject,
    });
    if (opts.exposeUi) await app.register(fastifySwaggerUi, { routePrefix: '/docs' });
  },
  { name: 'swagger' },
);
