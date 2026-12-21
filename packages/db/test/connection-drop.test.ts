/**
 * Real Postgres (postgres-js driver): a dropped TCP connection must never kill the process,
 * even when it happens in the middle of a transaction (the API's overnight crash).
 * Needs DATABASE_URL_TEST (a *_test database); skipped on PGlite-only runs.
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pgUrl = process.env.DATABASE_URL_TEST;
const here = fileURLToPath(new URL('.', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/connection-drop-child.ts', import.meta.url));
const tsxLoader = createRequire(import.meta.url).resolve('tsx');

function runChild(url: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', tsxLoader, fixture, url],
      { cwd: here, timeout: 20_000, env: { ...process.env, NODE_ENV: 'test' } },
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : err ? 1 : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

describe.skipIf(!pgUrl)('database connection drop (real Postgres)', () => {
  it('survives idle, in-flight and mid-transaction ECONNRESET and keeps answering queries', async () => {
    const res = await runChild(pgUrl!);
    const last = res.stdout.trim().split('\n').pop() ?? '';
    expect(res.code, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    const out = JSON.parse(last) as { ok: boolean; recovered: number; txErrors: string[]; swallowed: number };
    expect(out.ok).toBe(true);
    expect(out.recovered).toBe(3);
    // Every killed connection surfaced as a rejected query/transaction, never a crash.
    expect(out.txErrors).toHaveLength(2);
    expect(out.txErrors.every((e) => !e.startsWith('unexpected') && !e.startsWith('TypeError') && !e.startsWith('recovery-select'))).toBe(true);
  }, 30_000);
});
