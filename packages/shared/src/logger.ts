import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { CENSOR, scrubPii } from './scrub.js';

export type { Logger };

/** Fixed-depth redaction for headers (pino `redact`); everything else goes through `scrubPii`. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-internal-token"]',
  'req.headers["x-hub-signature-256"]',
];

export interface CreateLoggerOptions {
  level?: string;
  /** Extra fields bound to every line. */
  base?: Record<string, unknown>;
  /** Output stream (default stdout); mainly for tests. */
  destination?: DestinationStream;
}

/**
 * Creates a pino logger named after the module (e.g. "api", "gateway").
 * Every log object is deep-scrubbed of PII and secrets (phone, text, raw, …).
 * Do not put PII in the message string itself.
 */
export function createLogger(name: string, opts: CreateLoggerOptions = {}): Logger {
  const level = opts.level ?? process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info');
  const options: LoggerOptions = {
    name,
    level,
    base: { service: name, ...opts.base },
    redact: { paths: REDACT_PATHS, censor: CENSOR },
    formatters: {
      log: (obj) => scrubPii(obj) as Record<string, unknown>,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}
