import { describe, expect, it } from 'vitest';
import { isOptOutMessage, normalizeText } from '../src/optout.js';

describe('isOptOutMessage', () => {
  it.each([
    'parar',
    'PARAR',
    'Pare!',
    'sair',
    'quero sair da lista',
    'não quero',
    'NÃO QUERO mais',
    'nao quero', // without accent
    'Não  quero.', // extra spaces + punctuation
    'por favor, remover meu número',
    'pare de me mandar mensagem',
  ])('detects %j', (text) => {
    expect(isOptOutMessage(text)).toBe(true);
  });

  it.each([
    '',
    'Oi, quero saber o preço',
    'quero sim',
    'separar', // contains "parar" but not as a word
    'saires', // not a whole word
    'comparar planos',
    'parede',
  ])('ignores %j', (text) => {
    expect(isOptOutMessage(text)).toBe(false);
  });

  it('handles null/undefined', () => {
    expect(isOptOutMessage(null)).toBe(false);
    expect(isOptOutMessage(undefined)).toBe(false);
  });

  it('normalizeText strips accents and punctuation', () => {
    expect(normalizeText('  Não, QUERO!! ')).toBe('nao quero');
  });
});
