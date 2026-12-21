import type { AttributionSource } from '@crm/shared';
import { GATEWAY_QUEUES } from '../gateway/relay.js';
import type { SendMessageRequest } from '../gateway/contract/index.js';
import {
  and,
  contacts,
  conversations,
  count,
  desc,
  eq,
  ilike,
  inArray,
  like,
  or,
  lt,
  messages,
  ne,
  opportunities,
  sql,
  type Contact,
  type Conversation,
  type DbOrTx,
  type Message,
  tenants,
} from '@crm/db';
import {
  EVENTS,
  EVENT_QUEUE,
  MESSAGE_TYPES,
  isOptOutMessage,
  type ConversationStatus,
  type DeliveryStatus,
  type InboundMessage,
  type MessageReceivedEvent,
  type MessageType,
} from '@crm/shared';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { addOutboxEvent } from '../lib/outbox.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { safeJobId } from '../lib/queue.js';
import { logAccess, type AccessClient } from './access-logs.js';
import { canOverride, type Actor, type ServiceCtx } from './context.js';
import { ingestLead } from './leads.js';

export interface ConversationFilter {
  status?: ConversationStatus | undefined;
  contactId?: string | undefined;
  /** Contact name or phone, partial. */
  q?: string | undefined;
  /** `waiting`: pending handoff; `mine`: the contact's opportunity is owned by `userId`. */
  view?: 'waiting' | 'mine' | undefined;
  userId?: string | undefined;
  limit: number;
  offset: number;
}

/** Conversation has a handoff nobody accepted yet. */
const waitingCond = sql`exists (select 1 from handoffs h where h.tenant_id = ${conversations.tenantId} and h.conversation_id = ${conversations.id} and h.accepted_at is null)`;
const mineCond = (userId: string) =>
  sql`exists (select 1 from opportunities o where o.tenant_id = ${conversations.tenantId} and o.contact_id = ${conversations.contactId} and o.owner_user_id = ${userId})`;
/** Attribution source of the contact's latest opportunity (meta_lead_ad, google_lead_form, ctwa, organic...). */
const sourceExpr = sql<AttributionSource | null>`(select a.source::text from attributions a join opportunities o on o.tenant_id = a.tenant_id and o.id = a.opportunity_id
  where o.tenant_id = ${conversations.tenantId} and o.contact_id = ${conversations.contactId} order by o.created_at desc limit 1)`;

/** Tab counters of the inbox. */
export async function conversationCounts(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, userId: string) {
  const [row] = await ctx.db
    .select({
      all: count(),
      ai: sql<number>`count(*) filter (where ${conversations.status} = 'ai')::int`,
      waiting: sql<number>`count(*) filter (where ${waitingCond})::int`,
      mine: sql<number>`count(*) filter (where ${mineCond(userId)} and ${conversations.status} <> 'closed')::int`,
    })
    .from(conversations)
    .where(and(eq(conversations.tenantId, tenantId), sql`${conversations.status} <> 'closed'`));
  return { all: row?.all ?? 0, ai: row?.ai ?? 0, waiting: row?.waiting ?? 0, mine: row?.mine ?? 0 };
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function listConversations(ctx: ServiceCtx, tenantId: string, f: ConversationFilter) {
  const conds = [eq(conversations.tenantId, tenantId)];
  if (f.status) conds.push(eq(conversations.status, f.status));
  if (f.contactId) conds.push(eq(conversations.contactId, f.contactId));
  if (f.q) {
    const term = `%${escapeLike(f.q)}%`;
    const digits = f.q.replace(/\D/g, '');
    conds.push(or(ilike(contacts.name, term), ...(digits.length >= 3 ? [like(contacts.phoneE164, `%${digits}%`)] : []))!);
  }
  if (f.view === 'waiting') conds.push(waitingCond);
  if (f.view === 'mine' && f.userId) conds.push(mineCond(f.userId));
  const where = and(...conds);
  const join = and(eq(contacts.tenantId, conversations.tenantId), eq(contacts.id, conversations.contactId));
  const [rows, [total]] = await Promise.all([
    ctx.db
      .select({
        conversation: conversations,
        contact: { id: contacts.id, name: contacts.name, phoneE164: contacts.phoneE164, optedOut: contacts.optedOut },
        source: sourceExpr,
        waitingHuman: sql<boolean>`${waitingCond}`,
      })
      .from(conversations)
      .innerJoin(contacts, join)
      .where(where)
      .orderBy(sql`coalesce(greatest(${conversations.lastInboundAt}, ${conversations.lastOutboundAt}), ${conversations.createdAt}) desc`, desc(conversations.id))
      .limit(f.limit)
      .offset(f.offset),
    ctx.db.select({ n: count() }).from(conversations).innerJoin(contacts, join).where(where),
  ]);

  // Last message of each conversation on the page, in one query.
  const ids = rows.map((r) => r.conversation.id);
  const last = ids.length
    ? await ctx.db
        .selectDistinctOn([messages.conversationId], {
          conversationId: messages.conversationId,
          id: messages.id,
          text: messages.text,
          type: messages.type,
          direction: messages.direction,
          author: messages.author,
          deliveryStatus: messages.deliveryStatus,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(and(eq(messages.tenantId, tenantId), inArray(messages.conversationId, ids)))
        .orderBy(messages.conversationId, desc(messages.createdAt), desc(messages.id))
    : [];
  const byConv = new Map(last.map(({ conversationId, ...m }) => [conversationId, m]));
  return {
    items: rows.map((r) => ({ ...r.conversation, contact: r.contact, source: r.source, waitingHuman: r.waitingHuman, lastMessage: byConv.get(r.conversation.id) ?? null })),
    total: total?.n ?? 0,
  };
}

export async function getConversation(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, id: string): Promise<Conversation> {
  const [row] = await ctx.db
    .select()
    .from(conversations)
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, id)));
  if (!row) throw notFound('Conversa');
  return row;
}

/**
 * Changes who is talking: `human` silences the AI (takeover), `ai` gives the conversation back,
 * `closed` ends it. Taking over also makes the human the owner of the open opportunity.
 */
/** The open (non-terminal) opportunity of a contact, most recent first. */
export async function openOpportunityOf(db: ServiceCtx['db'], tenantId: string, contactId: string) {
  const [opp] = await db
    .select()
    .from(opportunities)
    .where(
      and(
        eq(opportunities.tenantId, tenantId),
        eq(opportunities.contactId, contactId),
        sql`${opportunities.stage} not in ('WON', 'LOST', 'DISQUALIFIED')`,
      ),
    )
    .orderBy(desc(opportunities.createdAt))
    .limit(1);
  return opp;
}

/**
 * An agent may act on a conversation only if no other human owns the deal;
 * managers/admins may take over anything (same rule as accepting a handoff).
 */
function assertMayAct(opp: { ownerType: string; ownerUserId: string | null } | undefined, actor: Actor) {
  if (actor.type !== 'human' || canOverride(actor) || !opp) return;
  if (opp.ownerType === 'human' && opp.ownerUserId && opp.ownerUserId !== actor.userId) {
    throw forbidden('Conversa atendida por outro atendente');
  }
}

export async function setConversationStatus(
  ctx: ServiceCtx,
  tenantId: string,
  id: string,
  status: ConversationStatus,
  actor: Actor,
  client?: AccessClient,
): Promise<Conversation> {
  const conv = await getConversation(ctx, tenantId, id);
  assertMayAct(await openOpportunityOf(ctx.db, tenantId, conv.contactId), actor);
  const row = await ctx.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(conversations)
      .set({ status, updatedAt: sql`now()` })
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, id)))
      .returning();
    if (!updated) throw notFound('Conversa');
    if (status === 'human' && actor.type === 'human') {
      if (conv.status !== 'human') await logAccess(tx, tenantId, client ?? { userId: actor.userId }, 'takeover', 'conversation', id);
      await tx
        .update(opportunities)
        .set({ ownerType: 'human', ownerUserId: actor.userId, updatedAt: sql`now()` })
        .where(
          and(
            eq(opportunities.tenantId, tenantId),
            eq(opportunities.contactId, updated.contactId),
            sql`${opportunities.stage} not in ('WON', 'LOST', 'DISQUALIFIED')`,
          ),
        );
    }
    return updated;
  });
  ctx.realtime.emitToTenant(tenantId, 'conversation.updated', row);
  return row;
}

// ---------------------------------------------------------------------------
// messages
// ---------------------------------------------------------------------------
export async function listMessages(
  ctx: ServiceCtx,
  tenantId: string,
  conversationId: string,
  opts: { limit: number; before?: Date | undefined },
): Promise<Message[]> {
  await getConversation(ctx, tenantId, conversationId);
  const conds = [eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId)];
  if (opts.before) conds.push(lt(messages.createdAt, opts.before));
  const rows = await ctx.db
    .select()
    .from(messages)
    .where(and(...conds))
    .orderBy(desc(messages.createdAt))
    .limit(opts.limit);
  return rows.reverse(); // chronological for the inbox
}

/**
 * A human attendant writes from the panel. Never sends directly: the message is stored as
 * `queued` and handed to the gateway's OutboundQueue, which applies every §3 rule.
 */
export async function sendHumanMessage(
  ctx: ServiceCtx,
  tenantId: string,
  conversationId: string,
  actor: Extract<Actor, { type: 'human' }>,
  text: string,
  client?: AccessClient,
): Promise<Message> {
  const userId = actor.userId;
  await assertTenantActive(ctx.db, tenantId);
  const [row] = await ctx.db
    .select({ conversation: conversations, contact: contacts })
    .from(conversations)
    .innerJoin(contacts, and(eq(contacts.tenantId, conversations.tenantId), eq(contacts.id, conversations.contactId)))
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)));
  if (!row) throw notFound('Conversa');
  const { conversation, contact } = row;
  if (conversation.status !== 'human') {
    throw conflict('Assuma a conversa antes de responder (status precisa ser "human")', { status: conversation.status });
  }
  assertMayAct(await openOpportunityOf(ctx.db, tenantId, contact.id), actor);
  if (contact.optedOut) throw new AppError('UNPROCESSABLE', 'Contato pediu para não receber mensagens (opt-out)');
  const { instanceId } = conversation;
  if (!instanceId) throw new AppError('UNPROCESSABLE', 'Conversa sem número de WhatsApp vinculado');

  // Message, gateway job (outbox) and audit row commit together: a Redis outage only delays the send.
  const { message, outboxId } = await ctx.db.transaction(async (tx) => {
    const [message] = await tx
      .insert(messages)
      .values({
        tenantId,
        conversationId,
        direction: 'outbound',
        author: 'human',
        authorUserId: userId,
        type: 'text',
        text,
        deliveryStatus: 'queued',
      })
      .returning();
    if (!message) throw new AppError('INTERNAL_ERROR', 'message insert failed');
    const outboxId = await addOutboxEvent(
      tx,
      gatewaySendEvent({ tenantId, instanceId, contact, conversation, text, kind: 'human', crmMessageId: message.id }),
    );
    await logAccess(tx, tenantId, client ?? { userId }, 'send_message', 'conversation', conversationId);
    return { message, outboxId };
  });
  await ctx.outbox.flush([outboxId]);
  ctx.realtime.emitToTenant(tenantId, 'message.created', message);
  return message;
}

// ---------------------------------------------------------------------------
// internal: gateway / agent-worker
// ---------------------------------------------------------------------------
const toMessageType = (t: string): MessageType => ((MESSAGE_TYPES as readonly string[]).includes(t) ? (t as MessageType) : 'other');

export interface InboundResult {
  contactId: string;
  opportunityId: string;
  conversationId: string;
  messageId: string;
  /** False when the same wa message id was already stored (gateway retry). */
  created: boolean;
  optedOut: boolean;
  conversationStatus: ConversationStatus;
}

/**
 * Records a lead message received by the gateway: dedups the contact by phone, opens the
 * opportunity with click-to-WhatsApp attribution (from `adContext`, §6) on first contact,
 * reuses the open conversation, stores the message idempotently and applies keyword opt-out.
 */
export async function recordInbound(
  ctx: ServiceCtx,
  tenantId: string,
  msg: InboundMessage,
  instanceId: string | null,
): Promise<InboundResult> {
  // Gateway redelivery (any conversation, even a closed one): answer with what was stored and
  // do not ingest again, so a repeated ad referral never becomes a second lead touch.
  const seen = await findInbound(ctx.db, tenantId, msg.messageId);
  if (seen) return seenResult(ctx, tenantId, seen);

  const ad = msg.adContext;
  const lead = await ingestLead(ctx, {
    tenantId,
    phone: msg.fromPhone,
    attribution: ad
      ? {
          source: 'meta_ctwa',
          sourceId: ad.sourceId ?? null,
          sourceUrl: ad.sourceUrl ?? null,
          ctwaClid: ad.ctwaClid ?? null,
          headline: ad.headline ?? null,
          body: ad.body ?? null,
          raw: { adContext: ad },
        }
      : { source: 'organic', raw: null },
  });

  const optOut = isOptOutMessage(msg.text);
  const at = new Date(msg.timestamp);

  const out = await ctx.db.transaction(async (tx) => {
    // The open conversation of this contact (one at a time); created on first message.
    let [conversation] = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.contactId, lead.contact.id), ne(conversations.status, 'closed')))
      .orderBy(desc(conversations.createdAt))
      .limit(1)
      .for('update');
    if (!conversation) {
      [conversation] = await tx
        .insert(conversations)
        .values({ tenantId, contactId: lead.contact.id, instanceId, status: 'ai', lastInboundAt: at })
        .returning();
      if (!conversation) throw new AppError('INTERNAL_ERROR', 'conversation insert failed');
    }

    const [inserted] = await tx
      .insert(messages)
      .values({
        tenantId,
        conversationId: conversation.id,
        direction: 'inbound',
        author: 'lead',
        type: toMessageType(msg.type),
        text: msg.text ?? null,
        mediaUrl: msg.mediaUrl ?? null,
        deliveryStatus: 'received',
        waMessageId: msg.messageId,
        raw: msg.raw ?? null,
        createdAt: at,
      })
      // Either unique index: (conversation, wa id) or inbound (tenant, wa id) from a concurrent delivery.
      .onConflictDoNothing()
      .returning();

    let message = inserted;
    if (!message) {
      const existing = await findInbound(tx, tenantId, msg.messageId);
      if (!existing) throw new AppError('INTERNAL_ERROR', 'message vanished after conflict');
      ({ message, conversation } = existing);
    } else {
      [conversation] = await tx
        .update(conversations)
        .set({
          lastInboundAt: sql`greatest(coalesce(${conversations.lastInboundAt}, ${at.toISOString()}::timestamptz), ${at.toISOString()}::timestamptz)`,
          ...(instanceId && !conversation.instanceId ? { instanceId } : {}),
          updatedAt: sql`now()`,
        })
        .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversation.id)))
        .returning();
      if (!conversation) throw new AppError('INTERNAL_ERROR', 'conversation update failed');
    }

    let optedOut = lead.contact.optedOut;
    let optOutId: string | null = null;
    if (optOut && !optedOut && inserted) {
      await tx
        .update(contacts)
        .set({ optedOut: true, optedOutAt: sql`now()`, updatedAt: sql`now()` })
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, lead.contact.id)));
      optedOut = true;
      optOutId = await addOutboxEvent(tx, gatewayOptOutEvent(tenantId, lead.contact.phoneE164));
    }

    // Wake the agent-worker (it debounces bursts): only for a new message of a conversation the
    // AI still owns, from a lead who has not opted out. The gateway's raw payload stays here.
    // The tenant's AI must be switched on (only possible after the onboarding form).
    let outboxId: string | null = null;
    // A suspended institution also stops the agent: never wake the worker for it.
    const tenantRow =
      inserted && conversation.status === 'ai' && !optedOut
        ? (await tx.select({ on: tenants.aiEnabled, status: tenants.status }).from(tenants).where(eq(tenants.id, tenantId)))[0]
        : undefined;
    const aiOn = !!tenantRow?.on && tenantRow.status === 'active';
    if (aiOn) {
      const event: MessageReceivedEvent = {
        type: EVENTS.messageReceived,
        tenantId,
        occurredAt: new Date().toISOString(),
        message: { ...msg, fromPhone: lead.contact.phoneE164, raw: null },
        contactId: lead.contact.id,
        conversationId: conversation.id,
      };
      outboxId = await addOutboxEvent(tx, {
        tenantId,
        queue: EVENT_QUEUE[event.type],
        name: event.type,
        payload: event,
        jobId: safeJobId('msg', tenantId, msg.messageId),
      });
    }
    return { conversation, message, created: !!inserted, optedOut, outboxId, optOutId };
  });

  if (out.created) {
    await ctx.outbox.flush([out.outboxId, out.optOutId]);
    ctx.realtime.emitToTenant(tenantId, 'message.created', out.message);
    ctx.realtime.emitToTenant(tenantId, 'conversation.updated', out.conversation);
  }
  return {
    contactId: lead.contact.id,
    opportunityId: lead.opportunity.id,
    conversationId: out.conversation.id,
    messageId: out.message.id,
    created: out.created,
    optedOut: out.optedOut,
    conversationStatus: out.conversation.status,
  };
}

async function findInbound(db: DbOrTx, tenantId: string, waMessageId: string) {
  const [row] = await db
    .select({ message: messages, conversation: conversations })
    .from(messages)
    .innerJoin(conversations, and(eq(conversations.tenantId, messages.tenantId), eq(conversations.id, messages.conversationId)))
    .where(and(eq(messages.tenantId, tenantId), eq(messages.direction, 'inbound'), eq(messages.waMessageId, waMessageId)))
    .limit(1);
  return row;
}

async function seenResult(
  ctx: ServiceCtx,
  tenantId: string,
  seen: { message: Message; conversation: Conversation },
): Promise<InboundResult> {
  const [contact] = await ctx.db
    .select({ optedOut: contacts.optedOut })
    .from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, seen.conversation.contactId)));
  const opp =
    (await openOpportunityOf(ctx.db, tenantId, seen.conversation.contactId)) ??
    (
      await ctx.db
        .select()
        .from(opportunities)
        .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.contactId, seen.conversation.contactId)))
        .orderBy(desc(opportunities.createdAt))
        .limit(1)
    )[0];
  if (!contact || !opp) throw notFound('Contato');
  return {
    contactId: seen.conversation.contactId,
    opportunityId: opp.id,
    conversationId: seen.conversation.id,
    messageId: seen.message.id,
    created: false,
    optedOut: contact.optedOut,
    conversationStatus: seen.conversation.status,
  };
}

export interface RecordOutboundInput {
  conversationId: string;
  author: 'ai' | 'human';
  authorUserId?: string | undefined;
  type: MessageType;
  text?: string | undefined;
  mediaUrl?: string | undefined;
  deliveryStatus: DeliveryStatus;
  waMessageId?: string | undefined;
}

/** Stores an outbound message produced elsewhere (AI reply already enqueued in the gateway). */
export async function recordOutbound(ctx: ServiceCtx, tenantId: string, input: RecordOutboundInput): Promise<Message> {
  await getConversation(ctx, tenantId, input.conversationId);
  const [message] = await ctx.db
    .insert(messages)
    .values({
      tenantId,
      conversationId: input.conversationId,
      direction: 'outbound',
      author: input.author,
      authorUserId: input.authorUserId ?? null,
      type: input.type,
      text: input.text ?? null,
      mediaUrl: input.mediaUrl ?? null,
      deliveryStatus: input.deliveryStatus,
      waMessageId: input.waMessageId ?? null,
    })
    .returning()
    .catch((err: unknown) => {
      if (pgErrorCode(err) === PG.uniqueViolation) throw conflict('Mensagem já registrada (waMessageId repetido)');
      throw err;
    });
  if (!message) throw new AppError('INTERNAL_ERROR', 'message insert failed');
  await ctx.db
    .update(conversations)
    .set({ lastOutboundAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, input.conversationId)));
  ctx.realtime.emitToTenant(tenantId, 'message.created', message);
  return message;
}

export async function updateDelivery(
  ctx: ServiceCtx,
  tenantId: string,
  messageId: string,
  input: { deliveryStatus: DeliveryStatus; waMessageId?: string | undefined; reason?: string | undefined },
): Promise<Message> {
  // Why it failed/was blocked (raw code, e.g. meta_130497) in raw.failureReason; cleared otherwise.
  const failed = input.deliveryStatus === 'failed' || input.deliveryStatus === 'blocked';
  const [row] = await ctx.db
    .update(messages)
    .set({
      deliveryStatus: input.deliveryStatus,
      raw:
        failed && input.reason
          ? sql`coalesce(${messages.raw}, '{}'::jsonb) || ${JSON.stringify({ failureReason: input.reason.slice(0, 200) })}::jsonb`
          : sql`coalesce(${messages.raw}, '{}'::jsonb) - 'failureReason'`,
      ...(input.waMessageId ? { waMessageId: input.waMessageId } : {}),
      updatedAt: sql`now()`,
    })
    .where(and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)))
    .returning();
  if (!row) throw notFound('Mensagem');
  ctx.realtime.emitToTenant(tenantId, 'message.updated', row);
  return row;
}

/**
 * Gateway refused the send (409). Final refusals mark the message `blocked`; temporary ones only
 * record why it waits (`raw.gatewayRejection`), the message stays `queued` and is retried.
 */
export async function noteRejection(
  db: DbOrTx,
  tenantId: string,
  messageId: string,
  rejection: { reason: string; retryAt?: string },
  final: boolean,
): Promise<Message | null> {
  const [row] = await db
    .update(messages)
    .set({
      ...(final ? { deliveryStatus: 'blocked' as const } : {}),
      raw: sql`coalesce(${messages.raw}, '{}'::jsonb) || ${JSON.stringify({ gatewayRejection: rejection })}::jsonb`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)))
    .returning();
  return row ?? null;
}

/** Outbox row that the relay delivers as POST /v1/messages to the gateway (see gateway/relay.ts). */
export function gatewaySendEvent(i: {
  tenantId: string;
  instanceId: string | null;
  contact: Pick<Contact, 'phoneE164' | 'optedOut' | 'consentContact'>;
  conversation: Pick<Conversation, 'lastInboundAt'>;
  text: string;
  kind: SendMessageRequest['kind'];
  crmMessageId: string;
  replyToMessageId?: string | undefined;
}) {
  const payload: SendMessageRequest = {
    ...(i.instanceId ? { instanceId: i.instanceId } : {}),
    tenantId: i.tenantId,
    toPhone: i.contact.phoneE164,
    text: i.text,
    kind: i.kind,
    crmMessageId: i.crmMessageId,
    ...(i.replyToMessageId ? { replyToMessageId: i.replyToMessageId } : {}),
    contact: { optedOut: i.contact.optedOut, consentContact: i.contact.consentContact, hasReplied: !!i.conversation.lastInboundAt },
  };
  return { tenantId: i.tenantId, queue: GATEWAY_QUEUES.send, name: 'message.send', payload, jobId: i.crmMessageId };
}

/** Opt-out decided in the CRM (keyword, manual): the gateway blocks the number at once. */
export const gatewayOptOutEvent = (tenantId: string, phone: string) => ({
  tenantId,
  queue: GATEWAY_QUEUES.optOut,
  name: 'contact.opt-out',
  payload: { tenantId, phone },
  jobId: safeJobId('optout', tenantId, phone),
});

/**
 * The gateway refused a send because the contact is on its own opt-out list: mirror it in the
 * CRM so the AI stops replying and the panel shows the opt-out. Permanent, like any opt-out.
 */
export async function markOptedOut(db: DbOrTx, tenantId: string, phoneE164: string) {
  return db
    .update(contacts)
    .set({ optedOut: true, optedOutAt: sql`coalesce(${contacts.optedOutAt}, now())`, updatedAt: sql`now()` })
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.phoneE164, phoneE164), eq(contacts.optedOut, false)))
    .returning();
}

export type GatewaySendRecheck = { req: SendMessageRequest } | { block: string };

/**
 * Anti-ban guard evaluated right before the relay hands a queued send to the gateway. A message
 * can wait in the outbox (ramp full, outside hours, gateway down, retries); meanwhile the lead
 * may have opted out, the conversation may have gone to a human (the AI must stay silent) or the
 * institution may have been suspended. The outbox payload is only a snapshot: never trust it.
 */
export async function revalidateGatewaySend(db: DbOrTx, req: SendMessageRequest): Promise<GatewaySendRecheck> {
  const [row] = await db
    .select({
      tenantStatus: tenants.status,
      optedOut: contacts.optedOut,
      consentContact: contacts.consentContact,
      conversationStatus: conversations.status,
      lastInboundAt: conversations.lastInboundAt,
    })
    .from(messages)
    .innerJoin(conversations, and(eq(conversations.tenantId, messages.tenantId), eq(conversations.id, messages.conversationId)))
    .innerJoin(contacts, and(eq(contacts.tenantId, conversations.tenantId), eq(contacts.id, conversations.contactId)))
    .innerJoin(tenants, eq(tenants.id, conversations.tenantId))
    .where(and(eq(messages.tenantId, req.tenantId), eq(messages.id, req.crmMessageId)));
  if (!row) return { block: 'message_not_found' };
  if (row.tenantStatus !== 'active') return { block: 'tenant_suspended' };
  if (row.optedOut) return { block: 'opted_out' };
  // AI-authored messages (reply/follow-up) only while the AI still owns the conversation.
  if (req.kind !== 'human' && row.conversationStatus !== 'ai') return { block: 'conversation_not_ai' };
  return {
    req: { ...req, contact: { optedOut: row.optedOut, consentContact: row.consentContact, hasReplied: !!row.lastInboundAt } },
  };
}

/** Suspended institution: nothing is sent (human or agent). */
export async function assertTenantActive(db: DbOrTx, tenantId: string) {
  const [t] = await db.select({ status: tenants.status }).from(tenants).where(eq(tenants.id, tenantId));
  if (!t) throw notFound('Tenant');
  if (t.status !== 'active') throw new AppError('TENANT_SUSPENDED', 'Instituição suspensa: envio parado');
}
