import { relations } from 'drizzle-orm';
import {
  agentProfiles,
  mcpServerTools,
  mcpServers,
  onboardingSubmissions,
  tenantIntegrations,
  agentRuns,
  agentStyleProfiles,
  auditLog,
  platformAdmins,
  brainEntries,
  brainExamples,
  brainVersionEntries,
  brainVersions,
  contactMemories,
  attributions,
  contacts,
  accessLogs,
  leadTouches,
  conversations,
  conversionEvents,
  followups,
  handoffs,
  knowledgeChunks,
  knowledgeDocs,
  messages,
  opportunities,
  qualifications,
  tenants,
  users,
  whatsappInstances,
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
  platformAdmin: one(platformAdmins, { fields: [users.platformAdminId], references: [platformAdmins.id] }),
}));

export const whatsappInstancesRelations = relations(whatsappInstances, ({ one, many }) => ({
  tenant: one(tenants, { fields: [whatsappInstances.tenantId], references: [tenants.id] }),
  conversations: many(conversations),
}));

export const contactsRelations = relations(contacts, ({ one, many }) => ({
  tenant: one(tenants, { fields: [contacts.tenantId], references: [tenants.id] }),
  opportunities: many(opportunities),
  conversations: many(conversations),
  memories: many(contactMemories),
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
  opportunity: one(opportunities, { fields: [agentRuns.opportunityId], references: [opportunities.id] }),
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

export const agentProfilesRelations = relations(agentProfiles, ({ one }) => ({
  tenant: one(tenants, { fields: [agentProfiles.tenantId], references: [tenants.id] }),
  createdByUser: one(users, { fields: [agentProfiles.createdBy], references: [users.id] }),
}));

export const brainVersionsRelations = relations(brainVersions, ({ one, many }) => ({
  tenant: one(tenants, { fields: [brainVersions.tenantId], references: [tenants.id] }),
  entries: many(brainVersionEntries),
}));

export const brainEntriesRelations = relations(brainEntries, ({ one, many }) => ({
  tenant: one(tenants, { fields: [brainEntries.tenantId], references: [tenants.id] }),
  approvedByUser: one(users, { fields: [brainEntries.approvedBy], references: [users.id] }),
  versions: many(brainVersionEntries),
  examples: many(brainExamples),
}));

// brain_version joins by (tenant_id, version); filter by tenant_id in queries.
export const brainVersionEntriesRelations = relations(brainVersionEntries, ({ one }) => ({
  version: one(brainVersions, {
    fields: [brainVersionEntries.tenantId, brainVersionEntries.brainVersion],
    references: [brainVersions.tenantId, brainVersions.version],
  }),
  entry: one(brainEntries, { fields: [brainVersionEntries.entryId], references: [brainEntries.id] }),
}));

export const brainExamplesRelations = relations(brainExamples, ({ one }) => ({
  entry: one(brainEntries, { fields: [brainExamples.entryId], references: [brainEntries.id] }),
  sourceConversation: one(conversations, { fields: [brainExamples.sourceConversationId], references: [conversations.id] }),
}));

export const contactMemoriesRelations = relations(contactMemories, ({ one }) => ({
  contact: one(contacts, { fields: [contactMemories.contactId], references: [contacts.id] }),
  sourceMessage: one(messages, { fields: [contactMemories.sourceMessageId], references: [messages.id] }),
}));

export const onboardingSubmissionsRelations = relations(onboardingSubmissions, ({ one }) => ({
  tenant: one(tenants, { fields: [onboardingSubmissions.tenantId], references: [tenants.id] }),
  submittedByUser: one(users, { fields: [onboardingSubmissions.submittedBy], references: [users.id] }),
}));

export const tenantIntegrationsRelations = relations(tenantIntegrations, ({ one }) => ({
  tenant: one(tenants, { fields: [tenantIntegrations.tenantId], references: [tenants.id] }),
}));

export const mcpServersRelations = relations(mcpServers, ({ one, many }) => ({
  tenant: one(tenants, { fields: [mcpServers.tenantId], references: [tenants.id] }),
  tools: many(mcpServerTools),
}));

export const mcpServerToolsRelations = relations(mcpServerTools, ({ one }) => ({
  server: one(mcpServers, { fields: [mcpServerTools.serverId], references: [mcpServers.id] }),
}));

export const agentStyleProfilesRelations = relations(agentStyleProfiles, ({ one }) => ({
  tenant: one(tenants, { fields: [agentStyleProfiles.tenantId], references: [tenants.id] }),
  approvedByUser: one(users, { fields: [agentStyleProfiles.approvedBy], references: [users.id] }),
}));

export const platformAdminsRelations = relations(platformAdmins, ({ many }) => ({
  proxyUsers: many(users),
  auditLog: many(auditLog),
}));

export const auditLogRelations = relations(auditLog, ({ one }) => ({
  tenant: one(tenants, { fields: [auditLog.tenantId], references: [tenants.id] }),
  platformAdmin: one(platformAdmins, { fields: [auditLog.platformAdminId], references: [platformAdmins.id] }),
}));
