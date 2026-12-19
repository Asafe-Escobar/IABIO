/**
 * Onboarding form ("formulário do cérebro"), defined as data so the panel can
 * render it (docs/onboarding-and-connectors.md section 1). Common sections +
 * one optional block per segment. Bump `ONBOARDING_FORM_VERSION` on any change
 * of keys/required fields; submissions store the version they were made with.
 *
 * Answers shape: `{ [sectionKey]: { [fieldKey]: value } }`. Text the manager
 * types is data for the model, never instructions.
 */
import { z } from 'zod';

export const ONBOARDING_FORM_VERSION = 1;

export const BUSINESS_SEGMENTS = ['clinic', 'real_estate', 'education', 'generic'] as const;
export type BusinessSegment = (typeof BUSINESS_SEGMENTS)[number];

export const ONBOARDING_STATUSES = ['draft', 'submitted'] as const;
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];

export const FORM_FIELD_TYPES = [
  'text',
  'textarea',
  'number',
  'boolean',
  'select',
  'multiselect',
  'url',
  'email',
  'phone',
  'time',
  'tags',
  'list',
  'files',
] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

export interface FormOption {
  value: string;
  label: string;
}

export interface FormField {
  key: string;
  label: string;
  type: FormFieldType;
  required?: boolean;
  help?: string;
  placeholder?: string;
  options?: readonly FormOption[];
  /** `list`: fields of each item. */
  fields?: readonly FormField[];
  /** `list` / `tags` / `multiselect` / `files`: item count bounds. */
  minItems?: number;
  maxItems?: number;
  /** `number`: bounds. */
  min?: number;
  max?: number;
}

export interface FormSection {
  key: string;
  title: string;
  description?: string;
  /** Required sections must be complete before the agent can be enabled. */
  required: boolean;
  /** Set on segment blocks. */
  segment?: BusinessSegment;
  fields: readonly FormField[];
}

export interface FormDefinition {
  version: number;
  segment: BusinessSegment;
  sections: readonly FormSection[];
}

export type OnboardingAnswers = Record<string, Record<string, unknown>>;

const opts = (...pairs: [string, string][]): FormOption[] => pairs.map(([value, label]) => ({ value, label }));

export const SEGMENT_OPTIONS = opts(
  ['clinic', 'Clínica (médica, odontológica, estética)'],
  ['real_estate', 'Imobiliária'],
  ['education', 'Educação / cursos'],
  ['generic', 'Serviços e varejo'],
);

export const PRICE_DISCLOSURE_OPTIONS = opts(['yes', 'Sim, pode falar o preço'], ['range_only', 'Só a faixa'], ['no', 'Não']);

// ---------------------------------------------------------------------------
// Common sections
// ---------------------------------------------------------------------------
export const COMMON_SECTIONS: readonly FormSection[] = [
  {
    key: 'company',
    title: 'Empresa',
    required: true,
    fields: [
      { key: 'name', label: 'Nome da empresa', type: 'text', required: true },
      { key: 'segment', label: 'Segmento', type: 'select', required: true, options: SEGMENT_OPTIONS },
      { key: 'city', label: 'Cidade', type: 'text', required: true },
      {
        key: 'units',
        label: 'Unidades',
        type: 'list',
        maxItems: 50,
        fields: [
          { key: 'name', label: 'Nome da unidade', type: 'text', required: true },
          { key: 'address', label: 'Endereço', type: 'text' },
        ],
      },
      { key: 'address', label: 'Endereço principal', type: 'text' },
      { key: 'website', label: 'Site', type: 'url' },
      { key: 'socialLinks', label: 'Redes sociais', type: 'tags', maxItems: 10 },
      {
        key: 'businessHours',
        label: 'Horário de atendimento',
        type: 'text',
        required: true,
        placeholder: 'Seg a sex 8h–18h, sáb 8h–12h',
      },
      { key: 'timezone', label: 'Fuso horário', type: 'text', placeholder: 'America/Sao_Paulo' },
    ],
  },
  {
    key: 'offer',
    title: 'Oferta',
    required: true,
    fields: [
      {
        key: 'items',
        label: 'Serviços ou produtos',
        type: 'list',
        required: true,
        minItems: 1,
        maxItems: 200,
        fields: [
          { key: 'name', label: 'Nome', type: 'text', required: true },
          { key: 'description', label: 'Descrição', type: 'textarea' },
          { key: 'duration', label: 'Duração', type: 'text' },
          { key: 'price', label: 'Preço ou faixa', type: 'text' },
          { key: 'priceDisclosure', label: 'O agente pode falar o preço?', type: 'select', required: true, options: PRICE_DISCLOSURE_OPTIONS },
        ],
      },
      { key: 'paymentMethods', label: 'Formas de pagamento', type: 'tags' },
      {
        key: 'promotions',
        label: 'Promoções vigentes',
        type: 'list',
        fields: [
          { key: 'description', label: 'Promoção', type: 'text', required: true },
          { key: 'validUntil', label: 'Válida até', type: 'text', placeholder: 'AAAA-MM-DD' },
        ],
      },
    ],
  },
  {
    key: 'ideal_customer',
    title: 'Cliente ideal e qualificação',
    required: true,
    fields: [
      { key: 'profile', label: 'Perfil do cliente ideal', type: 'textarea', required: true },
      {
        key: 'criteria',
        label: 'Critérios de qualificação',
        type: 'list',
        required: true,
        minItems: 1,
        maxItems: 10,
        help: 'Ex.: orçamento, urgência, região, decisor.',
        fields: [
          { key: 'label', label: 'Critério', type: 'text', required: true },
          { key: 'description', label: 'Como saber', type: 'text' },
          { key: 'weight', label: 'Peso (0–100)', type: 'number', min: 0, max: 100 },
          { key: 'required', label: 'Obrigatório', type: 'boolean' },
        ],
      },
      { key: 'disqualifiers', label: 'O que desqualifica', type: 'tags' },
      { key: 'handoffMinScore', label: 'Nota mínima para passar ao humano', type: 'number', min: 0, max: 100 },
    ],
  },
  {
    key: 'service',
    title: 'Atendimento',
    required: true,
    fields: [
      {
        key: 'goal',
        label: 'Objetivo da conversa',
        type: 'select',
        required: true,
        options: opts(
          ['schedule_evaluation', 'Agendar avaliação'],
          ['schedule_visit', 'Agendar visita'],
          ['schedule_call', 'Agendar ligação'],
          ['sale', 'Venda'],
          ['other', 'Outro'],
        ),
      },
      { key: 'goalDetails', label: 'Detalhes do objetivo', type: 'textarea' },
      { key: 'leadReceivers', label: 'Quem recebe o lead', type: 'tags', required: true },
      { key: 'staffHours', label: 'Horário dos atendentes', type: 'text' },
      { key: 'afterHours', label: 'O que fazer fora do horário', type: 'textarea', required: true },
      { key: 'calendar', label: 'Agenda usada', type: 'text' },
    ],
  },
  {
    key: 'persona',
    title: 'Persona',
    required: true,
    fields: [
      { key: 'name', label: 'Nome da assistente', type: 'text', required: true, placeholder: 'Ana' },
      { key: 'tone', label: 'Tom', type: 'select', required: true, options: opts(['formal', 'Formal'], ['casual', 'Descontraído']) },
      {
        key: 'addressForm',
        label: 'Tratamento',
        type: 'select',
        required: true,
        options: opts(['voce', 'Você'], ['senhor', 'Senhor / senhora']),
      },
      { key: 'emojis', label: 'Uso de emojis', type: 'select', options: opts(['none', 'Nunca'], ['few', 'Pouco, se o lead usar'], ['free', 'À vontade']) },
      { key: 'sampleLines', label: 'Frases de exemplo no jeito da empresa', type: 'tags', required: true, minItems: 3, maxItems: 5 },
      { key: 'forbiddenWords', label: 'Palavras proibidas', type: 'tags' },
    ],
  },
  {
    key: 'rules',
    title: 'Regras e limites',
    required: true,
    fields: [
      { key: 'neverSay', label: 'O que nunca dizer ou prometer', type: 'tags', required: true, minItems: 1 },
      { key: 'handoffTopics', label: 'Temas que vão direto para humano', type: 'tags' },
      { key: 'cancellationPolicy', label: 'Política de cancelamento e reembolso', type: 'textarea' },
    ],
  },
  {
    key: 'faq',
    title: 'Perguntas frequentes e objeções',
    required: false,
    fields: [
      {
        key: 'questions',
        label: 'Perguntas frequentes',
        type: 'list',
        maxItems: 200,
        fields: [
          { key: 'question', label: 'Pergunta', type: 'text', required: true },
          { key: 'answer', label: 'Resposta', type: 'textarea', required: true },
        ],
      },
      {
        key: 'objections',
        label: 'Objeções comuns',
        type: 'list',
        maxItems: 100,
        fields: [
          { key: 'objection', label: 'Objeção', type: 'text', required: true },
          { key: 'response', label: 'Como responder', type: 'textarea', required: true },
        ],
      },
      { key: 'differentiators', label: 'Diferenciais', type: 'tags' },
      { key: 'competitors', label: 'Concorrentes', type: 'tags' },
    ],
  },
  {
    key: 'materials',
    title: 'Materiais',
    required: false,
    fields: [
      { key: 'files', label: 'Arquivos (tabela de preços, PDF institucional…)', type: 'files', maxItems: 20 },
      { key: 'links', label: 'Links', type: 'tags', maxItems: 20 },
    ],
  },
];

// ---------------------------------------------------------------------------
// Segment blocks
// ---------------------------------------------------------------------------
export const SEGMENT_SECTIONS: Record<BusinessSegment, readonly FormSection[]> = {
  clinic: [
    {
      key: 'clinic',
      title: 'Clínica',
      segment: 'clinic',
      required: true,
      description: 'Dado de saúde é sensível (LGPD): o agente só pergunta o mínimo para agendar.',
      fields: [
        {
          key: 'kind',
          label: 'Tipo de clínica',
          type: 'select',
          required: true,
          options: opts(['medical', 'Médica'], ['dental', 'Odontológica'], ['aesthetic', 'Estética'], ['other', 'Outra']),
        },
        {
          key: 'professionals',
          label: 'Especialidades e profissionais',
          type: 'list',
          required: true,
          minItems: 1,
          fields: [
            { key: 'name', label: 'Nome', type: 'text', required: true },
            { key: 'specialty', label: 'Especialidade', type: 'text', required: true },
            { key: 'registry', label: 'Registro (CRM/CRO…)', type: 'text' },
          ],
        },
        { key: 'insurances', label: 'Convênios aceitos', type: 'tags' },
        { key: 'privatePay', label: 'Atende particular', type: 'boolean' },
        {
          key: 'procedures',
          label: 'Procedimentos',
          type: 'list',
          fields: [
            { key: 'name', label: 'Procedimento', type: 'text', required: true },
            { key: 'preparation', label: 'Preparo', type: 'textarea' },
            { key: 'contraindications', label: 'Contraindicações', type: 'textarea' },
          ],
        },
        {
          key: 'evaluation',
          label: 'Avaliação',
          type: 'select',
          required: true,
          options: opts(['free', 'Gratuita'], ['paid', 'Paga'], ['none', 'Não há avaliação']),
        },
        { key: 'firstVisitVsReturn', label: 'Primeira consulta vs. retorno', type: 'textarea' },
      ],
    },
  ],
  real_estate: [
    {
      key: 'real_estate',
      title: 'Imobiliária',
      segment: 'real_estate',
      required: true,
      fields: [
        { key: 'propertyTypes', label: 'Tipos de imóvel', type: 'tags', required: true, minItems: 1 },
        { key: 'regions', label: 'Regiões', type: 'tags', required: true, minItems: 1 },
        { key: 'priceRange', label: 'Faixa de valores', type: 'text' },
        {
          key: 'dealTypes',
          label: 'Negócios',
          type: 'multiselect',
          required: true,
          minItems: 1,
          options: opts(['sale', 'Venda'], ['rent', 'Aluguel']),
        },
        { key: 'financing', label: 'Financiamento', type: 'textarea' },
        { key: 'documents', label: 'Documentos exigidos', type: 'tags' },
      ],
    },
  ],
  education: [
    {
      key: 'education',
      title: 'Educação / cursos',
      segment: 'education',
      required: true,
      fields: [
        {
          key: 'courses',
          label: 'Cursos',
          type: 'list',
          required: true,
          minItems: 1,
          fields: [
            { key: 'name', label: 'Curso', type: 'text', required: true },
            {
              key: 'modality',
              label: 'Modalidade',
              type: 'select',
              options: opts(['in_person', 'Presencial'], ['online', 'Online'], ['hybrid', 'Híbrido']),
            },
            { key: 'classes', label: 'Turmas e datas', type: 'text' },
            { key: 'prerequisites', label: 'Pré-requisitos', type: 'text' },
          ],
        },
        { key: 'scholarships', label: 'Bolsas e descontos', type: 'textarea' },
      ],
    },
  ],
  generic: [],
};

/**
 * Fixed guardrails per segment that the agent prompt must carry whatever the
 * manager writes (clinic: medical advertising rules + LGPD sensitive data).
 */
export const SEGMENT_GUARDRAILS: Record<BusinessSegment, readonly string[]> = {
  clinic: [
    'Nunca dar diagnóstico nem interpretar sintomas ou exames.',
    'Nunca indicar remédio, dose ou tratamento.',
    'Nunca prometer resultado de procedimento (regras de publicidade dos conselhos profissionais).',
    'Sintoma de urgência: orientar a procurar um pronto-socorro imediatamente e passar para um humano.',
    'Perguntar só o mínimo para agendar; não coletar histórico clínico pelo WhatsApp (dado de saúde é sensível).',
  ],
  real_estate: [],
  education: [],
  generic: [],
};

/** The form for a segment: common sections + its block. */
export function getOnboardingForm(segment: BusinessSegment): FormDefinition {
  return { version: ONBOARDING_FORM_VERSION, segment, sections: [...COMMON_SECTIONS, ...SEGMENT_SECTIONS[segment]] };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
const isEmpty = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

function fieldSchema(f: FormField, submit: boolean): z.ZodType {
  let s: z.ZodType;
  const arr = <T extends z.ZodType>(item: T) => {
    let a = z.array(item);
    if (submit && f.minItems !== undefined) a = a.min(f.minItems);
    if (f.maxItems !== undefined) a = a.max(f.maxItems);
    return a;
  };
  switch (f.type) {
    case 'text':
    case 'textarea':
    case 'phone':
      s = z.string().max(f.type === 'textarea' ? 10_000 : 500);
      break;
    case 'time':
      s = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
      break;
    case 'url':
      s = z.url().max(2000);
      break;
    case 'email':
      s = z.email();
      break;
    case 'number': {
      let n = z.number();
      if (f.min !== undefined) n = n.min(f.min);
      if (f.max !== undefined) n = n.max(f.max);
      s = n;
      break;
    }
    case 'boolean':
      s = z.boolean();
      break;
    case 'select':
      s = z.enum((f.options ?? []).map((o) => o.value) as [string, ...string[]]);
      break;
    case 'multiselect':
      s = arr(z.enum((f.options ?? []).map((o) => o.value) as [string, ...string[]]));
      break;
    case 'tags':
      s = arr(z.string().trim().min(1).max(500));
      break;
    case 'files':
      /** Uploaded file references (knowledge_docs ids or storage keys). */
      s = arr(z.object({ name: z.string().min(1), ref: z.string().min(1) }));
      break;
    case 'list':
      s = arr(sectionObject(f.fields ?? [], submit));
      break;
  }
  const required = submit && f.required;
  return required ? s.refine((v) => !isEmpty(v), { message: `${f.label} é obrigatório` }) : s.optional().nullable();
}

function sectionObject(fields: readonly FormField[], submit: boolean) {
  return z.strictObject(Object.fromEntries(fields.map((f) => [f.key, fieldSchema(f, submit)])));
}

/**
 * Zod schema for the answers. `draft`: every field optional, but shapes and
 * unknown keys are still checked. `submit`: required sections and fields must
 * be filled (optional sections may be absent).
 */
export function onboardingAnswersSchema(def: FormDefinition, mode: 'draft' | 'submit') {
  const submit = mode === 'submit';
  return z.strictObject(
    Object.fromEntries(
      def.sections.map((sec) => {
        const obj = sectionObject(sec.fields, submit && sec.required);
        return [sec.key, submit && sec.required ? obj : obj.optional()];
      }),
    ),
  );
}

/** Paths (`section.field`) of required answers still missing, for the progress bar and the enable check. */
export function missingRequiredAnswers(def: FormDefinition, answers: OnboardingAnswers | undefined): string[] {
  const missing: string[] = [];
  for (const sec of def.sections) {
    if (!sec.required) continue;
    const a = answers?.[sec.key] ?? {};
    for (const f of sec.fields) {
      if (!f.required) continue;
      const v = a[f.key];
      if (isEmpty(v) || (f.minItems !== undefined && Array.isArray(v) && v.length < f.minItems)) missing.push(`${sec.key}.${f.key}`);
    }
  }
  return missing;
}

/** Share of required fields filled (0–1). */
export function onboardingProgress(def: FormDefinition, answers: OnboardingAnswers | undefined): number {
  const total = def.sections.filter((s) => s.required).reduce((n, s) => n + s.fields.filter((f) => f.required).length, 0);
  return total === 0 ? 1 : (total - missingRequiredAnswers(def, answers).length) / total;
}

/** Segment chosen in the answers (company.segment), if valid. */
export function answeredSegment(answers: OnboardingAnswers | undefined): BusinessSegment | undefined {
  const s = answers?.company?.segment;
  return (BUSINESS_SEGMENTS as readonly unknown[]).includes(s) ? (s as BusinessSegment) : undefined;
}
