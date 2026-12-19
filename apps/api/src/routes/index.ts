import type { FastifyPluginAsync } from 'fastify';
import type { AppDeps } from '../app.js';
import type { ServiceCtx } from '../services/context.js';
import { authRoutes } from './auth.js';
import { brainRoutes } from './brain.js';
import { contactRoutes } from './contacts.js';
import { conversationRoutes } from './conversations.js';
import { handoffRoutes } from './handoffs.js';
import { integrationRoutes } from './integrations.js';
import { internalRoutes } from './internal.js';
import { knowledgeRoutes } from './knowledge.js';
import { opportunityRoutes } from './opportunities.js';
import { userRoutes } from './users.js';
import { webhookRoutes } from './webhooks.js';

export const API_PREFIX = '/v1';

export const registerRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (app, { deps }) => {
  const ctx: ServiceCtx = { db: deps.db, publisher: deps.publisher, outbox: app.outbox, realtime: app.realtime, piiHashPepper: deps.config.PII_HASH_PEPPER };

  await app.register(
    async (v1) => {
      await v1.register(authRoutes, { ctx });
      await v1.register(userRoutes, { ctx });
      await v1.register(contactRoutes, { ctx });
      await v1.register(opportunityRoutes, { ctx });
      await v1.register(conversationRoutes, { ctx });
      await v1.register(handoffRoutes, { ctx });
      await v1.register(knowledgeRoutes, { ctx });
      await v1.register(integrationRoutes, { config: deps.config });
      await v1.register(brainRoutes, { ctx });
    },
    { prefix: API_PREFIX },
  );
  await app.register(internalRoutes, { ctx, allowedCidrs: deps.config.INTERNAL_ALLOWED_CIDRS, prefix: '/internal' });
  await app.register(webhookRoutes, { ctx, config: deps.config });
};
