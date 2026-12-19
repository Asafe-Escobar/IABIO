/** Gateway routes (5.3): internal network only, `Authorization: Bearer <GATEWAY_TOKEN>`. */
import { timingSafeEqual } from 'node:crypto';
import { and, eq, whatsappInstances, type Database } from '@crm/db';
import { isE164 } from '@crm/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { WhatsAppProvider } from '@crm/whatsapp-provider';
import type { InstanceManager } from './instance-manager.js';

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const tenantBody = z.object({ tenantId: z.uuid() });
const phone = z.string().refine(isE164, 'E.164');
const outboundText = z.object({
  tenantId: z.uuid(),
  instanceId: z.uuid(),
  toPhone: phone,
  text: z.string().min(1).max(4096),
  conversationId: z.uuid().optional(),
  replyToMessageId: z.string().optional(),
  author: z.enum(['ai', 'human']),
  dedupeKey: z.string().max(200).optional(),
  messageId: z.uuid().optional(),
});

export interface RouteDeps {
  db: Database;
  token: string;
  manager: Pick<InstanceManager, 'requestPairing' | 'pause' | 'resume' | 'getStatus'>;
  provider: Pick<WhatsAppProvider, 'enqueueText'>;
}

export function buildServer(deps: RouteDeps): FastifyInstance {
  // No request logging: bodies carry phone numbers and message text.
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });

  app.addHook('onRequest', async (req, reply) => {
    const h = req.headers.authorization ?? '';
    if (!h.startsWith('Bearer ') || !sameToken(h.slice(7), deps.token)) return reply.status(401).send({ error: 'unauthorized' });
  });
  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof z.ZodError ? 400 : ((err as { statusCode?: number }).statusCode ?? 409);
    reply.status(status).send({ error: err instanceof z.ZodError ? 'validation' : err instanceof Error ? err.message : 'error' });
  });

  /** The instance must belong to the tenant in the request. */
  const own = async (id: string, tenantId: string) => {
    const [row] = await deps.db
      .select({ id: whatsappInstances.id })
      .from(whatsappInstances)
      .where(and(eq(whatsappInstances.id, id), eq(whatsappInstances.tenantId, tenantId)));
    if (!row) throw Object.assign(new Error('instance not found'), { statusCode: 404 });
  };
  const idParam = z.object({ id: z.uuid() });

  app.post('/instances', async (req, reply) => {
    const body = tenantBody.extend({ label: z.string().max(100).optional(), proxyIp: z.string().max(100).optional() }).parse(req.body);
    const [row] = await deps.db
      .insert(whatsappInstances)
      .values({ tenantId: body.tenantId, label: body.label ?? null, proxyIp: body.proxyIp ?? null })
      .returning({ id: whatsappInstances.id, status: whatsappInstances.status });
    return reply.status(201).send(row);
  });

  app.post('/instances/:id/pair', async (req) => {
    const { id } = idParam.parse(req.params);
    const body = tenantBody.extend({ method: z.enum(['qr', 'code']), phone: phone.optional() }).parse(req.body);
    await own(id, body.tenantId);
    return deps.manager.requestPairing(id, body.method, body.phone);
  });

  app.get('/instances/:id/status', async (req) => {
    const { id } = idParam.parse(req.params);
    const { tenantId } = tenantBody.parse(req.query);
    await own(id, tenantId);
    return { id, status: await deps.manager.getStatus(id) };
  });

  app.post('/instances/:id/pause', async (req) => {
    const { id } = idParam.parse(req.params);
    await own(id, tenantBody.parse(req.body).tenantId);
    await deps.manager.pause(id);
    return { id, status: 'PAUSED' };
  });

  app.post('/instances/:id/resume', async (req) => {
    const { id } = idParam.parse(req.params);
    await own(id, tenantBody.parse(req.body).tenantId);
    await deps.manager.resume(id);
    return { id, status: await deps.manager.getStatus(id) };
  });

  app.post('/messages', async (req, reply) => {
    const msg = outboundText.parse(req.body);
    await own(msg.instanceId, msg.tenantId);
    return reply.status(202).send(await deps.provider.enqueueText(msg));
  });

  return app;
}
