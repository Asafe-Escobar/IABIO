import fastifyMultipart from '@fastify/multipart';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { AppError } from '../errors.js';
import { extractFileText, UPLOAD_MAX_BYTES } from '../lib/extract-text.js';
import { z } from 'zod';
import { idParam, knowledgeDocDto, page, pagination } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { createDoc, deleteDoc, getDoc, listDocs, updateDoc } from '../services/knowledge.js';
import { accessClient, authErrors, bearer } from './common.js';

const docBody = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(200_000),
  sourceUrl: z.url({ protocol: /^https?$/, hostname: z.regexes.domain }).max(2000).nullable().optional(),
  active: z.boolean().optional(),
});

export const knowledgeRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const meta = { tags: ['knowledge'], security: bearer };
  const writers = app.requireRole('admin', 'manager');

  app.get(
    '/knowledge-docs',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        querystring: pagination.extend({ q: z.string().trim().min(1).max(100).optional(), active: z.stringbool().optional() }),
        response: { 200: page(knowledgeDocDto), ...authErrors },
      },
    },
    async (req) => listDocs(ctx, req.user.tenantId, req.query),
  );

  app.get(
    '/knowledge-docs/:id',
    { preHandler: app.authenticate, schema: { ...meta, params: idParam, response: { 200: knowledgeDocDto, ...authErrors } } },
    async (req) => getDoc(ctx, req.user.tenantId, req.params.id),
  );

  app.post(
    '/knowledge-docs',
    { preHandler: writers, schema: { ...meta, body: docBody, response: { 201: knowledgeDocDto, ...authErrors } } },
    async (req, reply) => reply.status(201).send(await createDoc(ctx, req.user.tenantId, req.body)),
  );

  // Multipart only in this plugin (encapsulated): one file per request.
  await app.register(fastifyMultipart, { limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 4 } });

  app.post(
    '/knowledge-docs/upload',
    {
      preHandler: writers,
      schema: {
        ...meta,
        consumes: ['multipart/form-data'],
        description:
          'Envia um arquivo (campo `file`; PDF com texto, TXT, MD ou CSV; até 10 MB) e cria um documento da base com o texto extraído. Campo opcional `title` (padrão: nome do arquivo). 422 se o formato não for suportado ou não houver texto.',
        response: { 201: knowledgeDocDto, ...authErrors },
      },
    },
    async (req, reply) => {
      if (!req.isMultipart()) throw new AppError('BAD_REQUEST', 'Envie multipart/form-data com o campo file');
      const part = await req.file();
      if (!part || part.fieldname !== 'file') throw new AppError('BAD_REQUEST', 'Campo file ausente');
      let data: Buffer;
      try {
        data = await part.toBuffer();
      } catch {
        throw new AppError('PAYLOAD_TOO_LARGE', 'Arquivo maior que 10 MB');
      }
      const titleField = part.fields.title;
      const rawTitle = titleField && 'value' in titleField && typeof titleField.value === 'string' ? titleField.value : '';
      const title = (rawTitle.trim() || part.filename.replace(/\.[^.]+$/, '') || 'Documento').slice(0, 200);
      const content = await extractFileText({ filename: part.filename, mimetype: part.mimetype, data });
      return reply.status(201).send(await createDoc(ctx, req.user.tenantId, { title, content }));
    },
  );

  app.patch(
    '/knowledge-docs/:id',
    { preHandler: writers, schema: { ...meta, params: idParam, body: docBody.partial(), response: { 200: knowledgeDocDto, ...authErrors } } },
    async (req) => updateDoc(ctx, req.user.tenantId, req.params.id, req.body),
  );

  app.delete(
    '/knowledge-docs/:id',
    { preHandler: writers, schema: { ...meta, params: idParam, response: { 204: z.null(), ...authErrors } } },
    async (req, reply) => {
      await deleteDoc(ctx, req.user.tenantId, req.params.id, accessClient(req));
      return reply.status(204).send(null);
    },
  );
};
