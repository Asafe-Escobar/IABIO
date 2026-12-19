import { pino, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

/** Paths never written to logs (secrets, session material, PII-heavy fields). */
export const REDACT_PATHS = [
  'password',
  '*.password',
  'passwordHash',
  '*.passwordHash',
  'token',
  '*.token',
  'authorization',
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'encryptedCreds',
  'encryptedKeys',
  '*.encryptedCreds',
  '*.encryptedKeys',
  'creds',
  '*.creds',
];

export interface CreateLoggerOptions {
  level?: string;
  /** Extra fields bound to every line. */
  base?: Record<string, unknown>;
}

/** Creates a pino logger named after the module (e.g. "api", "gateway"). */
export function createLogger(name: string, opts: CreateLoggerOptions = {}): Logger {
  const level = opts.level ?? process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info');
  const options: LoggerOptions = {
    name,
    level,
    base: { service: name, ...opts.base },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return pino(options);
}
