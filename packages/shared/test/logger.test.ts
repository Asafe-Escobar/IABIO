import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/logger.js';
import { CENSOR, scrubPii } from '../src/scrub.js';

function capture() {
  const lines: string[] = [];
  const destination = { write: (s: string) => void lines.push(s) };
  return { lines, destination };
}

describe('createLogger', () => {
  it('scrubs PII at any depth (InboundMessage-like payload)', () => {
    const { lines, destination } = capture();
    const log = createLogger('gateway', { level: 'info', destination });
    log.info(
      {
        message: {
          instanceId: 'i1',
          fromPhone: '+5511987654321',
          text: 'meu cpf é 123',
          adContext: { ctwaClid: 'clid', headline: 'Promo' },
          raw: { key: { remoteJid: '5511987654321@s.whatsapp.net' } },
        },
        contact: { phone_e164: '+5511987654321', email: 'a@b.com' },
        headers: { authorization: 'Bearer x' },
      },
      'inbound',
    );
    const out = lines.join('');
    expect(out).not.toContain('5511987654321');
    expect(out).not.toContain('cpf');
    expect(out).not.toContain('clid');
    expect(out).not.toContain('a@b.com');
    expect(out).not.toContain('Bearer');
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.message.instanceId).toBe('i1');
    expect(parsed.message.fromPhone).toBe(CENSOR);
    expect(parsed.service).toBe('gateway');
  });
});

describe('scrubPii', () => {
  it('handles arrays, circular refs, null and keeps non-sensitive keys', () => {
    const a: Record<string, unknown> = { id: 1, items: [{ phone: '1' }], empty: null, text: null };
    a.self = a;
    expect(scrubPii(a)).toEqual({ id: 1, items: [{ phone: CENSOR }], empty: null, text: null, self: '[circular]' });
  });
});
