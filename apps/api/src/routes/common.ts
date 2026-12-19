import { errorResponseSchema } from '../errors.js';

/** Error responses documented in OpenAPI for authenticated routes. */
export const authErrors = {
  400: errorResponseSchema,
  401: errorResponseSchema,
  403: errorResponseSchema,
  404: errorResponseSchema,
  409: errorResponseSchema,
  422: errorResponseSchema,
} as const;

export const bearer = [{ bearerAuth: [] }];
export const internalSecurity = [{ internalToken: [] }];

/** Audit identity of the authenticated user (access_logs). */
export const accessClient = (req: { user: { id: string }; ip: string; headers: Record<string, string | string[] | undefined> }) => {
  const ua = req.headers['user-agent'];
  return { userId: req.user.id, ip: req.ip, userAgent: typeof ua === 'string' ? ua : null };
};
