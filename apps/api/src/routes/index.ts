import { platformRoutes } from './platform.js';
import type { FastifyPluginAsync } from 'fastify';
import type { AppDeps } from '../app.js';
import type { ServiceCtx } from '../services/context.js';
import { authRoutes } from './auth.js';
import { brainRoutes } from './brain.js';
import { contactRoutes } from './contacts.js';
import { conversationRoutes } from './conversations.js';
import { handoffRoutes } from './handoffs.js';
import { integrationRoutes } from './integrations.js';
import { onboardingRoutes } from './onboarding.js';
import { instanceRoutes } from './instances.js';
import { gatewayEventRoutes } from './gateway-events.js';
import { loadEncryptionKeys } from '@crm/shared';
import { defaultConnectionTester } from '../lib/connection-tests.js';
import { createMcpClient } from '../lib/mcp-client.js';
import { createSafeHttp } from '../lib/safe-http.js';
import type { ConnectorDeps } from '../services/connectors.js';
import { internalRoutes } from './internal.js';
import { knowledgeRoutes } from './knowledge.js';
import { opportunityRoutes } from './opportunities.js';
import { userRoutes } from './users.js';
import { webhookRoutes } from './webhooks.js';
import { reportRoutes } from './reports.js';
import { clinicalRoutes } from './clinical.js';
import { makeDefaultClinicalAiRunner, makeDefaultTextAiRunner } from '../services/clinical-ai.js';
import { makeDefaultExamVisionRunner } from '../services/exam-vision.js';
import { makeDefaultAudioTranscriptionRunner } from '../services/audio-transcription.js';
import { registrationRoutes } from './registrations.js';
import { aiChatRoutes } from './ai-chat.js';

export const API_PREFIX = '/v1';

export const registerRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (app, { deps }) => {
  const ctx: ServiceCtx = { db: deps.db, publisher: deps.publisher, outbox: app.outbox, realtime: app.realtime, piiHashPepper: deps.config.PII_HASH_PEPPER };
  const connectors: ConnectorDeps = {
    keys: loadEncryptionKeys({
      INTEGRATIONS_ENCRYPTION_KEY: deps.config.INTEGRATIONS_ENCRYPTION_KEY,
      INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS: deps.config.INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS,
    }),
    tester: deps.connectorProbes?.tester ?? defaultConnectionTester,
    mcp: deps.connectorProbes?.mcp ?? createMcpClient(createSafeHttp()),
    platform: { anthropicApiKey: deps.config.ANTHROPIC_API_KEY, openaiApiKey: deps.config.OPENAI_API_KEY, metaGraphVersion: deps.config.META_GRAPH_VERSION },
    defaultAiProvider: deps.config.AI_PROVIDER,
  };

  const playground = { connectors, embedderFor: app.embedderFor, runner: deps.sandboxRunner };
  const clinicalAi = deps.clinicalAi ?? makeDefaultClinicalAiRunner(ctx, connectors);
  const textAi = deps.textAi ?? makeDefaultTextAiRunner(ctx, connectors);
  const examVision = deps.examVision ?? makeDefaultExamVisionRunner(ctx, connectors);
  const audioTranscription = deps.audioTranscription ?? makeDefaultAudioTranscriptionRunner(ctx, connectors);

  await app.register(
    async (v1) => {
      const appUrl = deps.config.APP_URL;
      await v1.register(authRoutes, { ctx, keys: connectors.keys, appUrl });
      await v1.register(platformRoutes, { ctx, appUrl });
      await v1.register(userRoutes, { ctx, appUrl });
      await v1.register(contactRoutes, { ctx });
      await v1.register(opportunityRoutes, { ctx });
      await v1.register(conversationRoutes, { ctx, playground });
      await v1.register(handoffRoutes, { ctx });
      await v1.register(knowledgeRoutes, { ctx });
      await v1.register(integrationRoutes, { config: deps.config, ctx, connectors });
      await v1.register(onboardingRoutes, { ctx });
      await v1.register(instanceRoutes, { ctx });
      await v1.register(brainRoutes, { ctx, playground });
      await v1.register(reportRoutes, { ctx });
      await v1.register(clinicalRoutes, { ctx, clinicalAi, textAi, examVision, audioTranscription });
      await v1.register(registrationRoutes, { ctx });
      await v1.register(aiChatRoutes, { ctx, textAi });
    },
    { prefix: API_PREFIX },
  );
  await app.register(internalRoutes, { ctx, connectors, allowedCidrs: deps.config.INTERNAL_ALLOWED_CIDRS, prefix: '/internal' });
  await app.register(webhookRoutes, { ctx, config: deps.config });
  await app.register(gatewayEventRoutes, { ctx, secret: deps.config.GATEWAY_WEBHOOK_SECRET, allowedCidrs: deps.config.INTERNAL_ALLOWED_CIDRS });
};
