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
