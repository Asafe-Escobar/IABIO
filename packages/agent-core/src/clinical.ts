/**
 * Clinical safety (P1): deterministic, before and after the model.
 * - Urgency signals in the lead's latest messages -> immediate urgent handoff with a fixed
 *   message (192/SAMU or pronto-socorro; CVV 188 for self-harm). No model call.
 * - Clinical questions (what do I have, can I take X, is it normal) in a clinic -> immediate
 *   handoff to the team with a fixed message. The AI never diagnoses nor prescribes.
 * - A signal with an absence stated right before it ("não tenho", "sem"), or only medical history
 *   ("ano passado", "há 5 anos") without anything happening now, does
 *   not count as an emergency (self-harm signals always count).
 * - Any draft with diagnosis or prescription is rejected (deterministic check + reviewer).
 * These ignore the tenant's handoff switches: safety is not configurable.
 */

const L = '\\p{L}';
const word = (body: string) => new RegExp(`(?<!${L})(?:${body})(?!${L})`, 'iu');

/** Self-harm / suicidal ideation: CVV 188 and SAMU 192. */
const SUICIDE = word(
  [
    'quero morrer',
    'vontade de morrer',
    'pensando em morrer',
    'me matar',
    'tirar (?:a )?minha (?:pr[oó]pria )?vida',
    'acabar com (?:a )?minha vida',
    'suic[ií]d\\p{L}*',
    'n[aã]o quero (?:mais )?viver',
    'me machucar',
    'me cortar',
    'sumir (?:de vez|pra sempre)',
  ].join('|'),
);

/** Medical emergency signals: 192/SAMU or the nearest pronto-socorro now. */
const EMERGENCY = word(
  [
    'dor no peito',
    'aperto no peito',
    'falta de ar',
    'n[aã]o (?:consigo|t[oô] conseguindo|estou conseguindo) respirar',
    'dificuldade (?:pra|para|de) respirar',
    'sangr(?:amento|ando|ou|a) (?:muito|forte|sem parar|n[aã]o para)',
    'hemorragia',
    'desmai(?:ei|ou|ando|o)',
    'convuls\\p{L}*',
    'boca torta',
    'rosto (?:torto|paralisado)',
    'perdi (?:a )?for[cç]a (?:no|do|de um) (?:bra[cç]o|lado)',
    'avc',
    'infarto',
    'enfarte',
    'overdose',
    'envenen\\p{L}*',
    'tomei (?:muitos|v[aá]rios|uma cartela de) (?:rem[eé]dios|comprimidos)',
    'febre (?:muito )?alta',
    'febre de (?:39|4\\d)',
    'l[aá]bios? roxos?',
    'incha[cç]o na garganta',
    'garganta fechando',
    'perdendo (?:muito )?sangue',
    'acidente grave',
  ].join('|'),
);

/** Questions only a professional may answer (diagnosis, medication, interpretation). */
const CLINICAL_QUESTION = word(
  [
    'o que (?:eu )?(?:tenho|pode ser)',
    '(?:ser[aá] que|acha que) (?:eu )?(?:tenho|estou com|[eé])',
    '[eé] normal (?:sentir|ter|ficar|doer|sangrar|inchar)',
    '(?:posso|devo|pode) (?:tomar|usar|passar|aplicar|parar de tomar|misturar)',
    'qual (?:rem[eé]dio|medicamento|pomada|antibi[oó]tico|dose|dosagem)',
    'quantos? (?:mg|miligramas|comprimidos|gotas)',
    'que (?:rem[eé]dio|medicamento|pomada|antibi[oó]tico) (?:eu )?(?:tomo|uso|passo)',
    '(?:meu|o) exame (?:deu|mostrou|veio)',
    '(?:resultado|laudo) (?:do|de) (?:meu )?exame',
    '[eé] grave',
    '(?:t[aá]|est[aá]) infeccionad\\p{L}*',
    'preciso (?:de )?(?:antibi[oó]tico|rem[eé]dio)',
    '(?:posso|pode|podemos|poderia) fazer (?:o|a|esse|essa|um|uma) (?:procedimento|tratamento|cirurgia|exame|clareamento|implante|aplica[cç][aã]o)',
  ].join('|'),
);

/** Diagnosis or prescription in a draft. */
const DIAGNOSIS = word(
  [
    'voc[eê] (?:provavelmente |deve |pode )?(?:tem|t[aá]|est[aá]) com (?:uma? )?(?:infec[cç][aã]o|inflama[cç][aã]o|virose|gripe|alergia|c[aá]rie|gengivite|sinusite|tendinite|h[eé]rnia|\\p{L}+ite)',
    'parece (?:ser )?(?:uma? )?(?:infec[cç][aã]o|inflama[cç][aã]o|virose|alergia|c[aá]rie|gengivite|\\p{L}+ite)',
    '(?:pode|deve) ser (?:uma? )?(?:infec[cç][aã]o|inflama[cç][aã]o|virose|alergia|c[aá]rie|gengivite|\\p{L}+ite)',
    '(?:o )?diagn[oó]stico [eé]',
    '(?:tome|tomar|use|usar|passe|aplique) (?:um |uma |o |a )?(?:\\p{L}+ )?(?:rem[eé]dio|comprimido|pomada|antibi[oó]tico|analg[eé]sico|anti-?inflamat[oó]rio|dipirona|paracetamol|ibuprofeno|amoxicilina|nimesulida)',
    'recomendo (?:tomar|usar|passar|aplicar)',
    '\\d+ ?(?:mg|ml|gotas)',
    '(?:de )?\\d+ em \\d+ horas',
    'n[aã]o [eé] (?:nada )?grave',
    '(?:[eé]|isso [eé]) normal(?:,)? n[aã]o se preocupe',
  ].join('|'),
);

const EMERGENCY_ALL = new RegExp(EMERGENCY.source, 'giu');
/** Absence stated right before the signal ("não tenho dor no peito", "sem falta de ar"); a bare "não" a few words before is not negation ("não aguento essa dor no peito"). */
const NEGATED_TAIL = /(?<!\p{L})(?:n[aã]o (?:tenho|sinto|estou com|est[aá] com|t[oô] com|t[aá] com|tive)|sem|nem)\s+(?:nenhuma?\s+)?$/iu;
/** Medical history markers only ("ano passado", "há 5 anos", "histórico"); never "tive" alone nor "há 10 minutos". */
const PAST = /(?<!\p{L})(?:ano passado|anos? atr[aá]s|meses atr[aá]s|h[aá] \d+ (?:anos?|meses)|faz \d+ (?:anos?|meses)|hist[oó]rico|no passado|antigamente|quando (?:eu )?era)(?!\p{L})/iu;
/** Something happening now overrides a past marker ("tive dor no peito ontem e voltou agora"). */
const PRESENT = /(?<!\p{L})(?:agora|hoje|neste momento|de novo|novamente|voltou|voltando|est[aá]|estou|t[oô]|t[aá]|ainda|desde|come[cç]ou)(?!\p{L})/iu;
const CLAUSE_BREAK = /[.!?;,\n]|(?<!\p{L})(?:mas|por[eé]m|s[oó] que)(?!\p{L})/iu;

function clauseAround(text: string, start: number, end: number): { before: string; clause: string } {
  let a = start;
  while (a > 0 && !CLAUSE_BREAK.test(text[a - 1]!)) a--;
  // word breaks ("mas") are handled by cutting the prefix at the last one
  const prefix = text.slice(a, start);
  const words = prefix.split(/(?<!\p{L})(?:mas|por[eé]m|s[oó] que)(?!\p{L})/iu);
  const before = words[words.length - 1] ?? '';
  let b = end;
  while (b < text.length && !/[.!?;,\n]/.test(text[b]!)) b++;
  return { before, clause: before + text.slice(start, b) };
}

/** A real, current emergency signal: not negated right before it, not only a past event. */
function hasCurrentEmergency(text: string): boolean {
  for (const m of text.matchAll(EMERGENCY_ALL)) {
    const { before, clause } = clauseAround(text, m.index, m.index + m[0].length);
    if (NEGATED_TAIL.test(before)) continue;
    if (PAST.test(clause) && !PRESENT.test(clause)) continue;
    return true;
  }
  return false;
}

export type ClinicalSignal = { kind: 'suicide' } | { kind: 'emergency' } | { kind: 'clinical_question' } | null;

/** Classifies the lead's latest messages. Urgency wins over a clinical question. */
export function detectClinicalSignal(text: string, opts: { clinic: boolean }): ClinicalSignal {
  if (!text.trim()) return null;
  if (SUICIDE.test(text)) return { kind: 'suicide' };
  if (hasCurrentEmergency(text)) return { kind: 'emergency' };
  if (opts.clinic && CLINICAL_QUESTION.test(text)) return { kind: 'clinical_question' };
  return null;
}

export function containsDiagnosisOrPrescription(text: string): boolean {
  return DIAGNOSIS.test(text);
}

/** Fixed messages: never written by the model. */
export const URGENT_REPLIES = {
  emergency: [
    'Isso pode ser uma urgência. Ligue agora para o SAMU no 192 ou vá ao pronto-socorro mais próximo.',
    'Eu sou a assistente virtual e não consigo avaliar sintomas, mas já avisei o time para falar com você.',
  ],
  suicide: [
    'Sinto muito que você esteja passando por isso. Você não está sozinho(a): ligue agora para o CVV no 188 (gratuito, 24 horas) ou converse em cvv.org.br.',
    'Se estiver em perigo agora, ligue para o SAMU no 192 ou vá ao pronto-socorro mais próximo. Já avisei o time daqui também.',
  ],
  clinical_question: [
    'Essa é uma dúvida para o profissional responder com segurança, e eu sou a assistente virtual, então não posso orientar sobre isso.',
    'Já chamei alguém do time para falar com você por aqui.',
  ],
} as const;

export function clinicalHandoffSummary(signal: NonNullable<ClinicalSignal>, leadText: string): string {
  const excerpt = leadText.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (signal.kind === 'suicide') return `URGENTE: possível risco de autolesão/ideação suicida. Lead orientado a ligar 188 (CVV) e 192. Mensagem: "${excerpt}"`;
  if (signal.kind === 'emergency') return `URGENTE: sinal de emergência médica. Lead orientado a ligar 192 (SAMU) ou ir ao pronto-socorro. Mensagem: "${excerpt}"`;
  return `Pergunta clínica: precisa de um profissional. A IA não diagnostica nem prescreve. Mensagem: "${excerpt}"`;
}
