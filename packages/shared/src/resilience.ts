/**
 * Connection-level failures (Postgres via postgres-js, Redis, raw sockets) are transient by
 * nature: the pool reconnects on the next query and callers retry. They must never take the
 * process down, even when the driver leaks one outside the promise chain (an unhandled
 * rejection or an exception thrown from a timer). Anything else stays fatal.
 */

export interface ConnectionGuardLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  // Node.js sockets
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ERR_STREAM_DESTROYED',
  'ERR_SOCKET_CLOSED',
  // postgres-js connection errors
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'CONNECTION_TIMEOUT',
  'CONNECT_TIMEOUT',
  // Postgres SQLSTATE: connection exception class 08, server shutdown, too many connections
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  // Redis / ioredis
  'NR_CLOSED',
  'CONNECTION_BROKEN',
]);

function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * postgres-js 3.x bug: when a pooled connection dies while reserved (inside a transaction), a
 * buffered write can run in a setImmediate after the driver nulled its socket, throwing a
 * TypeError outside any try/catch. The dead connection is already out of the pool and the next
 * query gets a fresh one, so the process only needs to survive it.
 */
function isPostgresJsStaleSocketError(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  const stack = err.stack ?? '';
  return /postgres[\\/].*connection\.js/.test(stack) && /Cannot read properties of null/.test(err.message);
}

/** True for errors that mean "a connection died" and are safe to survive and retry. */
export function isTransientConnectionError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = errorCode(err);
  if (code && TRANSIENT_CODES.has(code)) return true;
  return isPostgresJsStaleSocketError(err);
}

function describeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return { name: err.name, message: err.message, code: errorCode(err), stack: err.stack };
  }
  return { message: String(err) };
}

/**
 * Process-level safety net: logs and swallows transient connection errors that escape the
 * promise chain; any other uncaught error is logged and still exits with code 1.
 * Returns a function that removes the handlers (tests).
 */
export function installConnectionErrorGuards(log: ConnectionGuardLogger): () => void {
  const onUncaught = (err: unknown) => {
    if (isTransientConnectionError(err)) {
      log.warn({ err: describeError(err) }, 'transient connection error escaped; process kept alive');
      return;
    }
    log.error({ err: describeError(err) }, 'fatal uncaught error');
    process.exit(1);
  };
  const onRejection = (reason: unknown) => {
    if (isTransientConnectionError(reason)) {
      log.warn({ err: describeError(reason) }, 'transient connection error escaped (unhandled rejection); process kept alive');
      return;
    }
    log.error({ err: describeError(reason) }, 'fatal unhandled rejection');
    process.exit(1);
  };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  return () => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onRejection);
  };
}
