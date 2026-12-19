import { z } from 'zod';

export const E164 = /^\+[1-9]\d{7,14}$/;
export const e164 = z.string().regex(E164, 'phone must be E.164');

export const INSTANCE_STATUSES = ['DISCONNECTED', 'PAIRING', 'CONNECTED', 'PAUSED', 'BLOCKED_OR_LOGGED_OUT'] as const;
export const instanceStatusSchema = z.enum(INSTANCE_STATUSES);
export type InstanceStatus = z.infer<typeof instanceStatusSchema>;

export const HEALTH_SIGNALS = ['unanswered_rate', 'optout_rate', 'send_failures', 'unexpected_disconnect', 'auth_error', 'ramp_exceeded'] as const;
export const HEALTH_ACTIONS = ['none', 'throttle', 'pause_followups', 'pause_sending_1h', 'pause_instance', 'queue_hold', 'alert'] as const;
export const healthSignalSchema = z.enum(HEALTH_SIGNALS);
export const healthActionSchema = z.enum(HEALTH_ACTIONS);
export type HealthSignal = z.infer<typeof healthSignalSchema>;
export type HealthAction = z.infer<typeof healthActionSchema>;

/** Summary of the Number Guard state, for the screen. */
export const HEALTH_STATUSES = ['ok', 'throttled', 'followups_paused', 'sending_paused', 'paused', 'blocked'] as const;
export const healthStatusSchema = z.enum(HEALTH_STATUSES);
export type HealthStatus = z.infer<typeof healthStatusSchema>;

// ---------------------------------------------------------------- inbound (SPEC 5.1)
export const MESSAGE_TYPES = ['text', 'audio', 'image', 'document', 'location', 'other'] as const;

export const adContextSchema = z.object({
  sourceId: z.string().optional(),
  sourceUrl: z.string().optional(),
  ctwaClid: z.string().optional(),
  headline: z.string().optional(),
  body: z.string().optional(),
});
export type AdContext = z.infer<typeof adContextSchema>;

export const inboundMessageSchema = z.object({
  instanceId: z.uuid(),
  messageId: z.string().min(1),
  fromPhone: e164,
  timestamp: z.iso.datetime({ offset: true }),
  type: z.enum(MESSAGE_TYPES),
  text: z.string().optional(),
  mediaUrl: z.string().optional(),
  adContext: adContextSchema.optional(),
  raw: z.unknown(),
});
export type InboundMessage = z.infer<typeof inboundMessageSchema>;

export const pairingPayloadSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('qr'), qr: z.string(), expiresAt: z.iso.datetime() }),
  z.object({ method: z.literal('code'), code: z.string(), expiresAt: z.iso.datetime() }),
]);
export type PairingPayload = z.infer<typeof pairingPayloadSchema>;

// ---------------------------------------------------------------- CRM → gateway
export const SEND_KINDS = ['reply', 'followup', 'human'] as const;
export const OUTBOUND_MEDIA_TYPES = ['image', 'audio', 'document', 'location'] as const;

export const outboundMediaSchema = z.object({
  type: z.enum(OUTBOUND_MEDIA_TYPES),
  url: z.url().optional(),
  caption: z.string().max(1024).optional(),
  fileName: z.string().max(200).optional(),
  location: z.object({ latitude: z.number(), longitude: z.number(), name: z.string().optional() }).optional(),
});

/** POST /v1/messages */
export const sendMessageRequestSchema = z
  .object({
    tenantId: z.uuid(),
    /** Omitted: the gateway picks a number (60% routing, SPEC 3.2). */
    instanceId: z.uuid().optional(),
    toPhone: e164,
    text: z.string().min(1).max(4096).optional(),
    media: outboundMediaSchema.optional(),
    kind: z.enum(SEND_KINDS),
    /** Idempotency key: the same crmMessageId is enqueued once. */
    crmMessageId: z.uuid(),
    /** WhatsApp id of the inbound message being answered (read receipt). */
    replyToMessageId: z.string().optional(),
    /** CRM view of the contact; the gateway also applies its own opt-out list. */
    contact: z.object({ optedOut: z.boolean(), consentContact: z.boolean(), hasReplied: z.boolean() }),
  })
  .refine((m) => (m.text === undefined) !== (m.media === undefined), { message: 'exactly one of text or media' });
export type SendMessageRequest = z.infer<typeof sendMessageRequestSchema>;

/** 202 */
export const sendMessageAcceptedSchema = z.object({ jobId: z.string(), instanceId: z.uuid() });
export type SendMessageAccepted = z.infer<typeof sendMessageAcceptedSchema>;

export const SEND_REJECT_REASONS = [
  'opted_out',
  'cold_outbound',
  'followup_not_allowed',
  'followup_limit',
  'outside_hours',
  'ramp_full',
  'instance_paused',
  'instance_unavailable',
  'url_shortener',
  'link_in_first_reply',
  'media_not_supported',
] as const;
export type SendRejectReason = (typeof SEND_REJECT_REASONS)[number];

/** 409 */
export const sendMessageRejectedSchema = z.object({
  error: z.literal('rejected'),
  reason: z.enum(SEND_REJECT_REASONS),
  /** When it may be tried again (outside_hours, ramp_full). */
  retryAt: z.iso.datetime().optional(),
});
export type SendMessageRejected = z.infer<typeof sendMessageRejectedSchema>;

/** POST /v1/instances */
export const createInstanceRequestSchema = z.object({
  tenantId: z.uuid(),
  label: z.string().max(100).optional(),
  /** Tenant timezone for the 08:00–20:00 window. */
  timezone: z.string().max(64).optional(),
  proxyIp: z.string().max(100).optional(),
});
/** POST /v1/instances/:id/pair */
export const pairRequestSchema = z.object({ tenantId: z.uuid(), method: z.enum(['qr', 'code']), phone: e164.optional() });
/** /pause, /resume */
export const tenantRequestSchema = z.object({ tenantId: z.uuid() });
/** POST /v1/contacts/opt-out */
export const optOutRequestSchema = z.object({ tenantId: z.uuid(), phone: e164 });

/** GET /v1/instances (array) and GET /v1/instances/:id */
export const instanceSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  label: z.string().nullable(),
  phone: z.string().nullable(),
  status: instanceStatusSchema,
  healthStatus: healthStatusSchema,
  connectedSince: z.iso.datetime().nullable(),
  ramp: z.object({
    tier: z.number().int(),
    daysConnected: z.number().int(),
    maxNewConversationsPerDay: z.number().int(),
    maxMessagesPerMinute: z.number().int(),
    newConversationsToday: z.number().int(),
    routingThreshold: z.number(),
  }),
  counters24h: z.object({ sent: z.number().int(), failed: z.number().int(), blocked: z.number().int(), inbound: z.number().int() }),
  signals: z.object({
    throttleFactor: z.number(),
    followupsPaused: z.boolean(),
    sendingPausedUntil: z.iso.datetime().nullable(),
  }),
  updatedAt: z.iso.datetime(),
});
export type Instance = z.infer<typeof instanceSchema>;

/** GET /v1/instances/:id/health-events?tenantId=&since= */
export const healthEventSchema = z.object({
  id: z.uuid(),
  instanceId: z.uuid(),
  signal: healthSignalSchema,
  action: healthActionSchema,
  value: z.number().nullable(),
  threshold: z.number().nullable(),
  details: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.iso.datetime(),
});
export type HealthEvent = z.infer<typeof healthEventSchema>;

// ---------------------------------------------------------------- gateway → CRM webhooks
export const DELIVERY_STATUSES = ['sent', 'delivered', 'read', 'failed', 'blocked'] as const;

const envelope = <T extends string, D extends z.ZodType>(type: T, data: D) =>
  z.object({ eventId: z.uuid(), type: z.literal(type), tenantId: z.uuid(), occurredAt: z.iso.datetime(), data });

export const webhookEventSchema = z.discriminatedUnion('type', [
  envelope('message.received', inboundMessageSchema),
  envelope(
    'message.status',
    z.object({
      crmMessageId: z.uuid(),
      instanceId: z.uuid(),
      status: z.enum(DELIVERY_STATUSES),
      waMessageId: z.string().optional(),
      /** Why it was blocked or failed. */
      reason: z.string().optional(),
    }),
  ),
  envelope(
    'instance.updated',
    z.object({
      instanceId: z.uuid(),
      status: instanceStatusSchema,
      healthStatus: healthStatusSchema,
      label: z.string().nullable(),
      phone: z.string().nullable(),
    }),
  ),
  envelope(
    'guard.event',
    z.object({
      instanceId: z.uuid(),
      signal: healthSignalSchema,
      action: healthActionSchema,
      value: z.number().nullable(),
      threshold: z.number().nullable(),
    }),
  ),
  envelope('contact.opted_out', z.object({ instanceId: z.uuid(), phone: e164, source: z.literal('keyword') })),
]);
export type WebhookEvent = z.infer<typeof webhookEventSchema>;
export type WebhookEventType = WebhookEvent['type'];
export type WebhookData<T extends WebhookEventType> = Extract<WebhookEvent, { type: T }>['data'];
