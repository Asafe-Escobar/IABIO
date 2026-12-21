import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { z } from 'zod';

export const ERROR_CODES = [
  'BAD_REQUEST',
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'UNPROCESSABLE',
  'PAYLOAD_TOO_LARGE',
  'RATE_LIMITED',
  'TENANT_SUSPENDED',
  'PASSWORD_CHANGE_REQUIRED',
  'TOKEN_INVALID',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_ERROR',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

const STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNPROCESSABLE: 422,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  TENANT_SUSPENDED: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  TOKEN_INVALID: 400,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

export class AppError extends Error {
  readonly statusCode: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = STATUS[code];
  }
}

export const notFound = (what: string) => new AppError('NOT_FOUND', `${what} não encontrado`);
export const forbidden = (msg = 'Acesso negado') => new AppError('FORBIDDEN', msg);
export const unauthorized = (msg = 'Não autenticado') => new AppError('UNAUTHORIZED', msg);
export const conflict = (msg: string, details?: unknown) => new AppError('CONFLICT', msg, details);

/** Standard error body: every non-2xx JSON response has this shape. */
export const errorResponseSchema = z
  .object({
    error: z.object({
      code: z.enum(ERROR_CODES),
      message: z.string(),
      details: z.unknown().optional(),
      requestId: z.string(),
    }),
  })
  .meta({ id: 'ErrorResponse' });
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

function codeForStatus(status: number): ErrorCode {
  const found = (Object.entries(STATUS) as [ErrorCode, number][]).find(([code, s]) => s === status && code !== 'VALIDATION_ERROR');
  if (found) return found[0];
  return status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST';
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | AppError, request, reply) => {
    const send = (status: number, code: ErrorCode, message: string, details?: unknown) =>
      reply.status(status).send({ error: { code, message, details, requestId: request.id } } satisfies ErrorResponse);

    if (err instanceof AppError) {
      if (err.statusCode >= 500) {
        // Server-side faults: details stay in the log, the client gets a generic message.
        request.log.error({ err, details: err.details }, err.message);
        return send(err.statusCode, err.code === 'SERVICE_UNAVAILABLE' ? err.code : 'INTERNAL_ERROR', err.code === 'SERVICE_UNAVAILABLE' ? err.message : 'Erro interno');
      }
      return send(err.statusCode, err.code, err.message, err.details);
    }

    if (hasZodFastifySchemaValidationErrors(err)) {
      return send(400, 'VALIDATION_ERROR', 'Requisição inválida', {
        context: err.validationContext,
        issues: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      });
    }

    if (isResponseSerializationError(err)) {
      request.log.error({ err, issues: err.cause.issues }, 'response serialization failed');
      return send(500, 'INTERNAL_ERROR', 'Erro interno');
    }

    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err }, 'unhandled error');
      return send(status, 'INTERNAL_ERROR', 'Erro interno');
    }
    // Fastify-native client errors (bad JSON, body too large, unsupported media type, JWT errors…)
    return send(status, codeForStatus(status), err.message);
  });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: `Rota ${request.method} ${request.url.split('?')[0]} não encontrada`, requestId: request.id },
    } satisfies ErrorResponse);
  });
}
