import { pgEnum } from 'drizzle-orm/pg-core';
import {
  AGENT_RUN_STATUSES,
  AUTH_TOKEN_KINDS,
  TENANT_STATUSES,
  AGENT_STYLE_STATUSES,
  BUSINESS_SEGMENTS,
  CONNECTION_TEST_STATUSES,
  INTEGRATION_PROVIDERS,
  MCP_TOOL_MODES,
  ONBOARDING_STATUSES,
  ATTRIBUTION_SOURCES,
  BRAIN_ENTRY_SOURCES,
  BRAIN_ENTRY_STATUSES,
  BRAIN_ENTRY_TYPES,
  BRAIN_EXAMPLE_OUTCOMES,
  BRAIN_VERSION_STATUSES,
  CONTACT_MEMORY_SOURCES,
  CONSENT_SOURCES,
  DATA_SUBJECT_REQUEST_STATUSES,
  DATA_SUBJECT_REQUEST_TYPES,
  CONVERSATION_STATUSES,
  CONVERSION_EVENT_NAMES,
  CONVERSION_PLATFORMS,
  CONVERSION_STATUSES,
  DELIVERY_STATUSES,
  FOLLOWUP_STATUSES,
  HANDOFF_REASONS,
  HEALTH_ACTIONS,
  HEALTH_SIGNALS,
  INSTANCE_STATUSES,
  MESSAGE_AUTHORS,
  MESSAGE_DIRECTIONS,
  MESSAGE_TYPES,
  OWNER_TYPES,
  PIPELINE_STAGES,
  REVIEWER_VERDICTS,
  TENANT_PLANS,
  USER_ROLES,
} from '@crm/shared';

export const tenantPlanEnum = pgEnum('tenant_plan', TENANT_PLANS);
export const userRoleEnum = pgEnum('user_role', USER_ROLES);
export const instanceStatusEnum = pgEnum('instance_status', INSTANCE_STATUSES);
export const healthSignalEnum = pgEnum('health_signal', HEALTH_SIGNALS);
export const healthActionEnum = pgEnum('health_action', HEALTH_ACTIONS);
export const consentSourceEnum = pgEnum('consent_source', CONSENT_SOURCES);
export const pipelineStageEnum = pgEnum('pipeline_stage', PIPELINE_STAGES);
export const ownerTypeEnum = pgEnum('owner_type', OWNER_TYPES);
export const attributionSourceEnum = pgEnum('attribution_source', ATTRIBUTION_SOURCES);
export const conversationStatusEnum = pgEnum('conversation_status', CONVERSATION_STATUSES);
export const messageDirectionEnum = pgEnum('message_direction', MESSAGE_DIRECTIONS);
export const messageAuthorEnum = pgEnum('message_author', MESSAGE_AUTHORS);
export const messageTypeEnum = pgEnum('message_type', MESSAGE_TYPES);
export const deliveryStatusEnum = pgEnum('delivery_status', DELIVERY_STATUSES);
export const reviewerVerdictEnum = pgEnum('reviewer_verdict', REVIEWER_VERDICTS);
export const handoffReasonEnum = pgEnum('handoff_reason', HANDOFF_REASONS);
export const followupStatusEnum = pgEnum('followup_status', FOLLOWUP_STATUSES);
export const conversionPlatformEnum = pgEnum('conversion_platform', CONVERSION_PLATFORMS);
export const conversionEventNameEnum = pgEnum('conversion_event_name', CONVERSION_EVENT_NAMES);
export const conversionStatusEnum = pgEnum('conversion_status', CONVERSION_STATUSES);
export const dataSubjectRequestTypeEnum = pgEnum('data_subject_request_type', DATA_SUBJECT_REQUEST_TYPES);
export const dataSubjectRequestStatusEnum = pgEnum('data_subject_request_status', DATA_SUBJECT_REQUEST_STATUSES);
export const agentRunStatusEnum = pgEnum('agent_run_status', AGENT_RUN_STATUSES);
export const brainEntryTypeEnum = pgEnum('brain_entry_type', BRAIN_ENTRY_TYPES);
export const brainEntryStatusEnum = pgEnum('brain_entry_status', BRAIN_ENTRY_STATUSES);
export const agentStyleStatusEnum = pgEnum('agent_style_status', AGENT_STYLE_STATUSES);
export const brainEntrySourceEnum = pgEnum('brain_entry_source', BRAIN_ENTRY_SOURCES);
export const brainVersionStatusEnum = pgEnum('brain_version_status', BRAIN_VERSION_STATUSES);
export const brainExampleOutcomeEnum = pgEnum('brain_example_outcome', BRAIN_EXAMPLE_OUTCOMES);
export const contactMemorySourceEnum = pgEnum('contact_memory_source', CONTACT_MEMORY_SOURCES);
export const businessSegmentEnum = pgEnum('business_segment', BUSINESS_SEGMENTS);
export const onboardingStatusEnum = pgEnum('onboarding_status', ONBOARDING_STATUSES);
export const integrationProviderEnum = pgEnum('integration_provider', INTEGRATION_PROVIDERS);
export const connectionTestStatusEnum = pgEnum('connection_test_status', CONNECTION_TEST_STATUSES);
export const mcpToolModeEnum = pgEnum('mcp_tool_mode', MCP_TOOL_MODES);
export const tenantStatusEnum = pgEnum('tenant_status', TENANT_STATUSES);
export const authTokenKindEnum = pgEnum('auth_token_kind', AUTH_TOKEN_KINDS);
