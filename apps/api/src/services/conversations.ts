import {
  and,
  contacts,
  conversations,
  count,
  desc,
  eq,
  lt,
  messages,
  ne,
  opportunities,
  sql,
  type Conversation,
  type Message,
} from '@crm/db';
import {
  MESSAGE_TYPES,
  isOptOutMessage,
  outboundQueueName,
  type ConversationStatus,
  type DeliveryStatus,
  type InboundMessage,
  type MessageType,
  type OutboundText,
} from '@crm/shared';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { canOverride, type Actor, type ServiceCtx } from './context.js';
import { ingestLead } from './leads.js';

export interface ConversationFilter {
  status?: ConversationStatus | undefined;
  contactId?: string | undefined;
  limit: number;
  offset: number;
}

export async function listConversations(ctx: ServiceCtx, tenantId: string, f: ConversationFilter) {
  const conds = [eq(conversations.tenantId, tenantId)];
  if (f.status) conds.push(eq(conversations.status, f.status));
  if (f.contactId) conds.push(eq(conversations.contactId, f.contactId));
  const where = and(...conds);
  const [items, [total]] = await Promise.all([
    ctx.db
      .select()
      .from(conversations)
      .where(where)
      .orderBy(sql`coalesce(${conversations.lastInboundAt}, ${conversations.createdAt}) desc`)
      .limit(f.limit)
      .offset(f.offset),
    ctx.db.select({ n: count() }).from(conversations).where(where),
  ]);
  return { items, total: total?.n ?? 0 };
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
async function openOpportunityOf(db: ServiceCtx['db'], tenantId: string, contactId: string) {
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
): Promise<Message> {
  const userId = actor.userId;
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
  if (!conversation.instanceId) throw new AppError('UNPROCESSABLE', 'Conversa sem número de WhatsApp vinculado');

  const [message] = await ctx.db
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

  const job: OutboundText & { messageId: string } = {
    tenantId,
    instanceId: conversation.instanceId,
    toPhone: contact.phoneE164,
    text,
    conversationId,
    author: 'human',
    dedupeKey: message.id,
    messageId: message.id,
  };
  try {
    await ctx.publisher.publish(outboundQueueName(conversation.instanceId), 'outbound.text', job, { jobId: message.id });
  } catch (err) {
    await ctx.db
      .update(messages)
      .set({ deliveryStatus: 'failed', updatedAt: sql`now()` })
      .where(and(eq(messages.tenantId, tenantId), eq(messages.id, message.id)));
    throw new AppError('SERVICE_UNAVAILABLE', 'Fila de envio indisponível; tente novamente', { cause: String(err) });
  }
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

  // Gateway retry after the conversation was closed: the message already exists elsewhere.
  const [seen] = await ctx.db
    .select({ message: messages, conversation: conversations })
    .from(messages)
    .innerJoin(conversations, and(eq(conversations.tenantId, messages.tenantId), eq(conversations.id, messages.conversationId)))
    .where(and(eq(messages.tenantId, tenantId), eq(messages.direction, 'inbound'), eq(messages.waMessageId, msg.messageId)))
    .limit(1);
  if (seen) {
    return {
      contactId: lead.contact.id,
      opportunityId: lead.opportunity.id,
      conversationId: seen.conversation.id,
      messageId: seen.message.id,
      created: false,
      optedOut: lead.contact.optedOut,
      conversationStatus: seen.conversation.status,
    };
  }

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
      .onConflictDoNothing({ target: [messages.conversationId, messages.waMessageId] })
      .returning();

    let message = inserted;
    if (!message) {
      [message] = await tx
        .select()
        .from(messages)
        .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversation.id), eq(messages.waMessageId, msg.messageId)));
      if (!message) throw new AppError('INTERNAL_ERROR', 'message vanished after conflict');
    } else {
      [conversation] = await tx
        .update(conversations)
        .set({
          lastInboundAt: sql`greatest(coalesce(${conversations.lastInboundAt}, ${at}), ${at})`,
          ...(instanceId && !conversation.instanceId ? { instanceId } : {}),
          updatedAt: sql`now()`,
        })
        .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversation.id)))
        .returning();
      if (!conversation) throw new AppError('INTERNAL_ERROR', 'conversation update failed');
    }

    let optedOut = lead.contact.optedOut;
    if (optOut && !optedOut && inserted) {
      await tx
        .update(contacts)
        .set({ optedOut: true, optedOutAt: sql`now()`, updatedAt: sql`now()` })
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, lead.contact.id)));
      optedOut = true;
    }
    return { conversation, message, created: !!inserted, optedOut };
  });

  if (out.created) {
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
  input: { deliveryStatus: DeliveryStatus; waMessageId?: string | undefined },
): Promise<Message> {
  const [row] = await ctx.db
    .update(messages)
    .set({
      deliveryStatus: input.deliveryStatus,
      ...(input.waMessageId ? { waMessageId: input.waMessageId } : {}),
      updatedAt: sql`now()`,
    })
    .where(and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)))
    .returning();
  if (!row) throw notFound('Mensagem');
  ctx.realtime.emitToTenant(tenantId, 'message.updated', row);
  return row;
}
