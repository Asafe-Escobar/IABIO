/**
 * Agent traces in Langfuse (optional: only with LANGFUSE_PUBLIC_KEY/SECRET_KEY). Never the lead's
 * text, the replies or the reasoning: only ids, model, tokens, cost, latency, tool names, the
 * reviewer verdict and the prompt version. Best effort: a tracing failure never affects a turn.
 */
import { randomUUID } from 'node:crypto';
import type { TurnResult } from './turn.js';

export interface TurnTrace {
  tenantId: string;
  conversationId: string;
  agentRunId?: string;
  result: TurnResult;
  startedAt: Date;
}

export interface Tracer {
  turn(trace: TurnTrace): Promise<void>;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export class LangfuseTracer implements Tracer {
  constructor(
    private readonly opts: { publicKey: string; secretKey: string; host?: string; fetch?: FetchLike; timeoutMs?: number },
  ) {}

  async turn(t: TurnTrace): Promise<void> {
    const r = t.result;
    const traceId = randomUUID();
    const end = new Date(t.startedAt.getTime() + r.latencyMs);
    const metadata = {
      tenantId: t.tenantId,
      agentRunId: t.agentRunId ?? null,
      status: r.status,
      skipReason: r.skipReason ?? null,
      handoffReason: r.handoff?.reason ?? null,
      reviewerVerdict: r.reviewerVerdict,
      attempts: r.attempts,
      promptVersion: r.promptVersion,
      tools: r.toolCalls.map((c) => ({ name: c.name, ok: c.ok, latencyMs: c.latencyMs })),
      scheduling: r.scheduling ?? null,
    };
    const batch = [
      {
        id: randomUUID(),
        timestamp: t.startedAt.toISOString(),
        type: 'trace-create',
        body: {
          id: traceId,
          timestamp: t.startedAt.toISOString(),
          name: 'agent.turn',
          sessionId: t.conversationId,
          release: r.promptVersion,
          tags: [r.status, `prompt:${r.promptVersion}`],
          metadata,
        },
      },
      {
        id: randomUUID(),
        timestamp: t.startedAt.toISOString(),
        type: 'generation-create',
        body: {
          id: randomUUID(),
          traceId,
          name: 'turn',
          model: r.model,
          startTime: t.startedAt.toISOString(),
          endTime: end.toISOString(),
          usage: { input: r.usage.inputTokens, output: r.usage.outputTokens, unit: 'TOKENS' },
          costDetails: { total: r.costUsd },
          metadata: { cacheReadTokens: r.usage.cacheReadTokens, cacheWriteTokens: r.usage.cacheWriteTokens },
        },
      },
    ];
    const auth = Buffer.from(`${this.opts.publicKey}:${this.opts.secretKey}`).toString('base64');
    const res = await (this.opts.fetch ?? fetch)(`${(this.opts.host ?? 'https://cloud.langfuse.com').replace(/\/$/, '')}/api/public/ingestion`, {
      method: 'POST',
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify({ batch }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5_000),
    });
    if (!res.ok && res.status !== 207) throw new Error(`langfuse ingestion -> ${res.status}`);
  }
}

/** The tracer from env, or undefined when Langfuse is not configured. */
export function tracerFromEnv(env: Record<string, string | undefined>): Tracer | undefined {
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) return undefined;
  return new LangfuseTracer({ publicKey, secretKey, ...(env.LANGFUSE_HOST?.trim() ? { host: env.LANGFUSE_HOST.trim() } : {}) });
}
