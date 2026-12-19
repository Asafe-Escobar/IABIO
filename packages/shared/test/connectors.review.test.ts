/**
 * Review tests (Lince) for 1fba4c3 (connectors / MCP URL validation).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { describe, expect, it } from 'vitest';
import { mcpServerUrlSchema } from '../src/connectors.js';

const ok = (u: string) => mcpServerUrlSchema.safeParse(u).success;

describe('mcpServerUrlSchema', () => {
  it('normalised numeric forms of loopback are refused (WHATWG URL turns them into dotted IPs)', () => {
    expect(ok('https://2130706433/mcp')).toBe(false);
    expect(ok('https://0x7f.1/mcp')).toBe(false);
    expect(ok('https://[::1]/mcp')).toBe(false);
  });

  // [m] Non-public ranges still accepted: CGNAT 100.64/10, benchmark 198.18/15, multicast/reserved
  // 224+/240+, 255.255.255.255. Suggested fix: parse with node:net BlockList (like internal.ts) and
  // deny all IANA special-purpose ranges; for names, the API must resolve DNS at test/discovery
  // time and refuse private answers (name checks alone are bypassed by 127.0.0.1.nip.io).
  it.fails('special-purpose IPv4 ranges are refused', () => {
    expect(ok('https://100.64.0.1/mcp')).toBe(false);
    expect(ok('https://198.18.0.1/mcp')).toBe(false);
    expect(ok('https://240.0.0.1/mcp')).toBe(false);
  });
});
