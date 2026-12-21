/**
 * Transactional outbox (AGENTS.md §9): services write the event in the same transaction as the
 * state change (`addOutboxEvent`), and the relay publishes it to BullMQ afterwards. If Redis is
 * down the change still commits and the event waits in `outbox_events` until the relay succeeds.
 *
 * Delivery is at-least-once: every job carries a deterministic BullMQ jobId (its own or
 * `outbox__<id>`), so a republish after a crash between "published" and "marked" is a no-op.
 * Several API replicas may run the relay: rows are claimed with FOR UPDATE SKIP LOCKED.
 *
 * A failing row backs off exponentially (from its `updated_at`, i.e. the last attempt), so it
 * never sits at the head of the queue blocking others; after MAX_ATTEMPTS it is dead: left out
 * of the pending query and logged as an error for manual handling.
 * Locks are held while publishing (bounded by publishTimeoutMs per row; SKIP LOCKED keeps
 * other replicas moving).
 */
import { and, inArray, isNotNull, isNull, lt, outboxEvents, sql, type DbOrTx } from '@crm/db';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db.js';
import type { JobPublisher } from './queue.js';
import { withTimeout } from './signatures.js';

declare module 'fastify' {
  interface FastifyInstance {
    outbox: OutboxRelay;
  }
}

export interface OutboxEventInput {
  tenantId: string;
  queue: string;
  name: string;
  payload: unknown;
  /** BullMQ jobId (no ':'); also dedupes the outbox row per tenant. */
  jobId?: string | undefined;
}

/** Writes an event inside the caller's transaction. Returns its id, or null if the jobId already exists. */
export async function addOutboxEvent(tx: DbOrTx, e: OutboxEventInput): Promise<string | null> {
  const [row] = await tx
    .insert(outboxEvents)
    .values({ tenantId: e.tenantId, queue: e.queue, name: e.name, payload: e.payload, jobId: e.jobId ?? null })
    .onConflictDoNothing()
    .returning({ id: outboxEvents.id });
  return row?.id ?? null;
}

export interface Outbox {
  /** Publishes these events now (post-commit fast path). Never throws: failures stay pending for the relay. */
  flush(ids: (string | null)[]): Promise<void>;
}

export interface OutboxRelay extends Outbox {
  /** Publishes up to one batch of pending events; returns how many were published. */
  drain(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

export interface OutboxRelayOptions {
  db: Db;
  publisher: JobPublisher;
  log: FastifyBaseLogger;
  /** Poll interval of the background relay; 0 disables polling (flush still works). */
  intervalMs: number;
  batchSize?: number;
  publishTimeoutMs?: number;
  /** First retry delay of a failed row, doubled per attempt. Default 2 s. */
  backoffBaseSeconds?: number;
  /** Published rows older than this are deleted by the relay. */
  retentionDays?: number;
  /**
   * Ceiling of the relay's own backoff when the database is unreachable: after n failed ticks
   * the next one waits intervalMs * 2^n, capped at this. Default 30 s.
   */
  maxBackoffMs?: number;
}

export const OUTBOX_MAX_ATTEMPTS = 20;

/**
 * Thrown by a publisher when the target said "not now, try at `notBefore`" (gateway 409
 * outside_hours / ramp_full / paused). The row stays pending with `payload.notBefore`, and the
 * attempt is not counted: it is not a failure and must never make the event dead.
 */
export class RetryLaterError extends Error {
  constructor(message: string, readonly notBefore: Date) {
    super(message);
  }
}
const notBeforeDue = sql`(${outboxEvents.payload}->>'notBefore' is null or (${outboxEvents.payload}->>'notBefore')::timestamptz <= now())`;
/** Retry a row that failed n times after base * 2^(n-1) seconds (capped at 1 h) from its last attempt. */
const retryDue = (baseSeconds: number) =>
  sql`(${outboxEvents.attempts} = 0 or ${outboxEvents.updatedAt} <= now() - make_interval(secs => least(${baseSeconds}::float8 * power(2, ${outboxEvents.attempts} - 1), 3600)))`;

export const outboxJobId = (row: { id: string; jobId: string | null }) => row.jobId ?? `outbox__${row.id}`;

export function createOutboxRelay(opts: OutboxRelayOptions): OutboxRelay {
  const batchSize = opts.batchSize ?? 100;
  const publishTimeoutMs = opts.publishTimeoutMs ?? 5_000;
  const retentionDays = opts.retentionDays ?? 7;
  const due = retryDue(opts.backoffBaseSeconds ?? 2);
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;
  let lastPrune = 0;
  /** Consecutive ticks that failed (database unreachable); drives the retry backoff. */
  let failures = 0;

  async function publishPending(ids?: string[]): Promise<number> {
    return opts.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(outboxEvents)
        .where(
          and(
            isNull(outboxEvents.publishedAt),
            lt(outboxEvents.attempts, OUTBOX_MAX_ATTEMPTS),
            due,
            notBeforeDue,
            ids ? inArray(outboxEvents.id, ids) : undefined,
          ),
        )
        .orderBy(outboxEvents.createdAt)
        .limit(batchSize)
        .for('update', { skipLocked: true });
      let published = 0;
      for (const row of rows) {
        try {
          await withTimeout(
            opts.publisher.publish(row.queue, row.name, row.payload, { jobId: outboxJobId(row), tx }),
            publishTimeoutMs,
            'outbox publish',
          );
          await tx
            .update(outboxEvents)
            .set({ publishedAt: sql`now()`, attempts: sql`${outboxEvents.attempts} + 1`, lastError: null })
            .where(inArray(outboxEvents.id, [row.id]));
          published++;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (err instanceof RetryLaterError) {
            await tx
              .update(outboxEvents)
              .set({
                payload: sql`jsonb_set(${outboxEvents.payload}, '{notBefore}', to_jsonb(${err.notBefore.toISOString()}::text))`,
                lastError: message.slice(0, 500),
              })
              .where(inArray(outboxEvents.id, [row.id]));
            continue;
          }
          await tx
            .update(outboxEvents)
            .set({ attempts: sql`${outboxEvents.attempts} + 1`, lastError: message.slice(0, 500) })
            .where(inArray(outboxEvents.id, [row.id]));
          if (row.attempts + 1 >= OUTBOX_MAX_ATTEMPTS) {
            opts.log.error({ outboxId: row.id, queue: row.queue, name: row.name, err: message }, 'outbox event dead after max attempts');
          } else {
            opts.log.warn({ outboxId: row.id, queue: row.queue, name: row.name, err: message }, 'outbox publish failed; will retry');
          }
          // The queue is most likely down: stop instead of waiting a timeout per row. This row is
          // now in backoff, so the next round starts with the others.
          break;
        }
      }
      return published;
    });
  }

  async function prune() {
    if (Date.now() - lastPrune < 3_600_000) return;
    lastPrune = Date.now();
    await opts.db
      .delete(outboxEvents)
      .where(and(isNotNull(outboxEvents.publishedAt), lt(outboxEvents.publishedAt, sql`now() - make_interval(days => ${retentionDays})`)));
  }

  const tick = async () => {
    try {
      // Drain in batches until empty (or a failure leaves rows pending).
      while (!stopped && (await publishPending()) === batchSize);
      await prune();
      failures = 0;
    } catch (err) {
      // A dropped database connection rejects the batch transaction; the pool reconnects on a
      // later query, so keep the relay alive and retry with exponential backoff.
      failures++;
      opts.log.error({ err }, 'outbox relay error');
    }
  };

  const nextDelay = () => {
    if (opts.intervalMs <= 0) return opts.intervalMs;
    if (failures === 0) return opts.intervalMs;
    return Math.min(opts.intervalMs * 2 ** Math.min(failures, 10), maxBackoffMs);
  };

  const schedule = () => {
    if (stopped || opts.intervalMs <= 0) return;
    timer = setTimeout(() => {
      running = tick().finally(schedule);
    }, nextDelay());
    timer.unref();
  };

  return {
    async flush(ids) {
      const wanted = ids.filter((id): id is string => !!id);
      if (wanted.length === 0) return;
      try {
        await publishPending(wanted);
      } catch (err) {
        opts.log.error({ err }, 'outbox flush failed; relay will retry');
      }
    },
    drain: () => publishPending(),
    start() {
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
