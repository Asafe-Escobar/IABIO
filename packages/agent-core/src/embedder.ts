/**
 * Embeddings (docs/agent-brain.md section 9). Anthropic has no embeddings API: production uses
 * Voyage (`voyage-3`, 1024 dimensions, same as `knowledge_chunks`); tests use `FakeEmbedder`.
 */
import { createHash } from 'node:crypto';

export const EMBEDDING_DIMENSIONS = 1024;

export interface Embedder {
  /** `query` for search text, `document` for stored content (Voyage optimizes each side). */
  embed(texts: string[], inputType: 'query' | 'document'): Promise<number[][]>;
}

export class VoyageEmbedder implements Embedder {
  constructor(
    private readonly opts: { apiKey: string; model?: string; baseUrl?: string; timeoutMs?: number },
  ) {}

  async embed(texts: string[], inputType: 'query' | 'document'): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await fetch(`${this.opts.baseUrl ?? 'https://api.voyageai.com'}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify({ input: texts, model: this.opts.model ?? 'voyage-3', input_type: inputType }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
    });
    if (!res.ok) throw new Error(`voyage embeddings failed: HTTP ${res.status}`);
    const body = (await res.json()) as { data: { embedding: number[]; index: number }[] };
    return [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }
}

/** Deterministic, offline: same text, same unit vector. Similar texts are NOT close; use in tests only. */
export class FakeEmbedder implements Embedder {
  public calls: string[][] = [];
  constructor(private readonly dimensions = EMBEDDING_DIMENSIONS) {}

  async embed(texts: string[], _inputType?: 'query' | 'document'): Promise<number[][]> {
    this.calls.push(texts);
    return texts.map((t) => {
      const out: number[] = [];
      let block = createHash('sha256').update(t).digest();
      while (out.length < this.dimensions) {
        for (const byte of block) if (out.length < this.dimensions) out.push(byte / 127.5 - 1);
        block = createHash('sha256').update(block).digest();
      }
      const norm = Math.hypot(...out) || 1;
      return out.map((v) => v / norm);
    });
  }
}
