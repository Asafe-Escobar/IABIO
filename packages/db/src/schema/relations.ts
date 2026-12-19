import { relations } from 'drizzle-orm';
import {
  agentRuns,
  attributions,
  contacts,
  accessLogs,
  leadTouches,
  conversations,
  conversionEvents,
  followups,
  handoffs,
  instanceHealthEvents,
  knowledgeChunks,
  knowledgeDocs,
  messages,
  opportunities,
  qualifications,
  tenants,
  users,
  whatsappInstances,
  whatsappSessions,
} from './tables.js';

// Relation joins use the parent id only; tenant consistency is enforced by the
// composite foreign keys. Queries must still filter by tenant_id.

export const tenantsRelations = relations(tenants, ({ many }) => ({
  users: many(users),
  contacts: many(contacts),
  whatsappInstances: many(whatsappInstances),
}));

export const usersRelations = relations(users, ({ one }) => ({
  tenant: one(tenants, { fields: [users.tenantId], references: [tenants.id] }),
}));

export const whatsappInstancesRelations = relations(whatsappInstances, ({ one, many }) => ({
  tenant: one(tenants, { fields: [whatsappInstances.tenantId], references: [tenants.id] }),
  session: one(whatsappSessions),
  healthEvents: many(instanceHealthEvents),
  conversations: many(conversations),
}));

export const whatsappSessionsRelations = relations(whatsappSessions, ({ one }) => ({
  instance: one(whatsappInstances, { fields: [whatsappSessions.instanceId], references: [whatsappInstances.id] }),
}));

export const instanceHealthEventsRelations = relations(instanceHealthEvents, ({ one }) => ({
  instance: one(whatsappInstances, { fields: [instanceHealthEvents.instanceId], references: [whatsappInstances.id] }),
}));

export const contactsRelations = relations(contacts, ({ one, many }) => ({
  tenant: one(tenants, { fields: [contacts.tenantId], references: [tenants.id] }),
  opportunities: many(opportunities),
  conversations: many(conversations),
}));

export const opportunitiesRelations = relations(opportunities, ({ one, many }) => ({
  contact: one(contacts, { fields: [opportunities.contactId], references: [contacts.id] }),
  owner: one(users, { fields: [opportunities.ownerUserId], references: [users.id] }),
  attribution: one(attributions),
  leadTouches: many(leadTouches),
  qualifications: many(qualifications),
  handoffs: many(handoffs),
  followups: many(followups),
  conversionEvents: many(conversionEvents),
}));

export const attributionsRelations = relations(attributions, ({ one }) => ({
  opportunity: one(opportunities, { fields: [attributions.opportunityId], references: [opportunities.id] }),
}));

export const conversationsRelations = relations(conversations, ({ one, many }) => ({
  contact: one(contacts, { fields: [conversations.contactId], references: [contacts.id] }),
  instance: one(whatsappInstances, { fields: [conversations.instanceId], references: [whatsappInstances.id] }),
  messages: many(messages),
  agentRuns: many(agentRuns),
  handoffs: many(handoffs),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  conversation: one(conversations, { fields: [messages.conversationId], references: [conversations.id] }),
  authorUser: one(users, { fields: [messages.authorUserId], references: [users.id] }),
}));

export const qualificationsRelations = relations(qualifications, ({ one }) => ({
  opportunity: one(opportunities, { fields: [qualifications.opportunityId], references: [opportunities.id] }),
}));

export const agentRunsRelations = relations(agentRuns, ({ one }) => ({
  conversation: one(conversations, { fields: [agentRuns.conversationId], references: [conversations.id] }),
}));

export const handoffsRelations = relations(handoffs, ({ one }) => ({
  opportunity: one(opportunities, { fields: [handoffs.opportunityId], references: [opportunities.id] }),
  conversation: one(conversations, { fields: [handoffs.conversationId], references: [conversations.id] }),
  assignedUser: one(users, { fields: [handoffs.assignedUserId], references: [users.id] }),
}));

export const followupsRelations = relations(followups, ({ one }) => ({
  opportunity: one(opportunities, { fields: [followups.opportunityId], references: [opportunities.id] }),
}));

export const knowledgeDocsRelations = relations(knowledgeDocs, ({ many }) => ({
  chunks: many(knowledgeChunks),
}));

export const knowledgeChunksRelations = relations(knowledgeChunks, ({ one }) => ({
  doc: one(knowledgeDocs, { fields: [knowledgeChunks.docId], references: [knowledgeDocs.id] }),
}));

export const conversionEventsRelations = relations(conversionEvents, ({ one }) => ({
  opportunity: one(opportunities, { fields: [conversionEvents.opportunityId], references: [opportunities.id] }),
}));

export const accessLogsRelations = relations(accessLogs, ({ one }) => ({
  user: one(users, { fields: [accessLogs.userId], references: [users.id] }),
}));

export const leadTouchesRelations = relations(leadTouches, ({ one }) => ({
  opportunity: one(opportunities, { fields: [leadTouches.opportunityId], references: [opportunities.id] }),
  contact: one(contacts, { fields: [leadTouches.contactId], references: [contacts.id] }),
}));
