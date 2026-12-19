import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Config } from '../config.js';
import { AppError, errorResponseSchema } from '../errors.js';
import { googleLeadFormKey } from '../lib/signatures.js';
import { authErrors, bearer } from './common.js';

/** Settings an admin pastes into the ad platforms. Secrets are per tenant (derived), never the master key. */
export const integrationRoutes: FastifyPluginAsyncZod<{ config: Config }> = async (app, { config }) => {
  app.get(
    '/integrations/google-lead-form',
    {
      preHandler: app.requireRole('admin'),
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
};
