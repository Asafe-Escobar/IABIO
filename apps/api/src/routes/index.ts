import type { FastifyPluginAsync } from 'fastify';
import type { AppDeps } from '../app.js';

export const registerRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async () => {};
