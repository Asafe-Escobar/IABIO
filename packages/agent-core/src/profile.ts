/**
 * Business profile and persona (docs/agent-brain.md section 3). The schema lives in @crm/shared
 * (stored versioned in `agent_profiles`); here we only make parsing forgiving: a field that fails
 * validation falls back to the template profile instead of failing the turn, so a bad onboarding
 * edit never silences the agent.
 */
import { agentProfileSchema, DEFAULT_AGENT_PROFILE, type AgentProfile } from '@crm/shared';

export type { AgentProfile };

export function parseAgentProfile(raw: unknown): AgentProfile {
  const input: Record<string, unknown> = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {};
  // No criteria configured yet => template criteria (an explicit [] is respected).
  if (input.qualificationCriteria === undefined) input.qualificationCriteria = DEFAULT_AGENT_PROFILE.qualificationCriteria;
  for (let i = 0; i < 20; i++) {
    const res = agentProfileSchema.safeParse(input);
    if (res.success) return res.data;
    const keys = new Set(res.error.issues.map((iss) => String(iss.path[0])));
    for (const k of keys) {
      const fallback = (DEFAULT_AGENT_PROFILE as Record<string, unknown>)[k];
      if (fallback === undefined) delete input[k];
      else input[k] = fallback;
    }
  }
  return DEFAULT_AGENT_PROFILE;
}
