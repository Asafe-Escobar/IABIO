/**
 * Review tests (Lince) for packages/shared (commits 4188189, 1ff8f8d).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { describe, expect, it } from 'vitest';
import { InvalidPhoneError, isOptOutMessage, normalizePhone, toE164 } from '../src/index.js';

describe('normalizePhone — Brazilian formats (checklist §5)', () => {
  const cases: [string, string][] = [
    ['(11) 98765-4321', '+5511987654321'],
    ['11987654321', '+5511987654321'],
    ['11 9 8765 4321', '+5511987654321'],
    ['+55 11 98765-4321', '+5511987654321'],
    ['5511987654321', '+5511987654321'],
    ['005511987654321', '+5511987654321'],
    ['011987654321', '+5511987654321'], // trunk prefix 0
    ['5511987654321@s.whatsapp.net', '+5511987654321'],
    ['551187654321@s.whatsapp.net', '+5511987654321'], // legacy 8-digit JID
    ['(11) 3456-7890', '+551134567890'], // landline keeps 8 digits
    ['  +55 (21) 99876-5432  ', '+5521998765432'],
  ];
  it.each(cases)('%s → %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each(['', '   ', 'abc', '123', '+55', '99999999999999999', '(00) 0000-0000', '120363012345678901@g.us'])(
    'rejects %j',
    (input) => {
      expect(normalizePhone(input)).toBeNull();
    },
  );

  // Finding: group JIDs (…@g.us) must never become a contact (§3.1.5 forbids groups).
  it('does not turn a group JID into a phone', () => {
    expect(normalizePhone('5511987654321-1612345678@g.us')).toBeNull();
  });

  // Finding (LGPD): the error message carries the raw phone; it ends up in logs/HTTP errors.
  it.fails('InvalidPhoneError does not echo the input in its message', () => {
    try {
      toE164('11 1234');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidPhoneError);
      expect((err as Error).message).not.toContain('1234');
    }
  });
});

describe('isOptOutMessage (§3.1.4)', () => {
  it.each(['PARAR', 'Pare!', 'quero sair', 'Não quero mais', 'nao quero', 'NÃO QUERO.', 'remover meu número', 'por favor, pare de mandar'])(
    'opt-out: %j',
    (text) => {
      expect(isOptOutMessage(text)).toBe(true);
    },
  );

  it.each(['oi, quero saber o preço', 'parcelamento?', 'saindo do trabalho te respondo', 'removedor de manchas', 'comparar planos', 'preparar orçamento'])(
    'not opt-out (no substring match): %j',
    (text) => {
      expect(isOptOutMessage(text)).toBe(false);
    },
  );
});
