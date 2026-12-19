/**
 * Volume ramp per WhatsApp number (AGENTS.md section 3.2) and load routing.
 *
 * | Time on gateway         | New conversations/day | Messages/minute |
 * | Week 1                  | 20                    | 4               |
 * | Week 2                  | 40                    | 6               |
 * | Weeks 3–4               | 80                    | 8               |
 * | After 1 month, no alerts| 150                   | 10              |
 *
 * Ceilings are multiplied by `throttle_factor` (Number Guard, section 3.6).
 * Routing: no number operates above 60% of its ceiling; above that, new leads
 * go to another number.
 */

export interface RampTier {
  /** Tier applies from this many full days since `connected_since`. */
  fromDay: number;
  maxNewConversationsPerDay: number;
  maxMessagesPerMinute: number;
  /** Tier only reachable with no Number Guard alerts in the lookback period. */
  requiresNoAlerts?: boolean;
}

export interface RampConfig {
  /** Sorted by `fromDay` ascending; first tier must start at day 0. */
  tiers: readonly RampTier[];
  /** Share of the ceiling above which the router sends new leads elsewhere (default 0.6). */
  routingThreshold: number;
}

export const DEFAULT_RAMP: RampConfig = {
  tiers: [
    { fromDay: 0, maxNewConversationsPerDay: 20, maxMessagesPerMinute: 4 },
    { fromDay: 7, maxNewConversationsPerDay: 40, maxMessagesPerMinute: 6 },
    { fromDay: 14, maxNewConversationsPerDay: 80, maxMessagesPerMinute: 8 },
    { fromDay: 30, maxNewConversationsPerDay: 150, maxMessagesPerMinute: 10, requiresNoAlerts: true },
  ],
  routingThreshold: 0.6,
};

export interface RampInput {
  /** `whatsapp_instances.connected_since`; null = not connected (no sending). */
  connectedSince: Date | null;
  now: Date;
  /**
   * `whatsapp_instances.throttle_factor`, 0 < f <= 1 (default 1). Clamped to [0, 1];
   * small factors can floor a ceiling to 0 (see `throttledToZero`).
   */
  throttleFactor?: number;
  /** Any Number Guard alert in the lookback period (blocks tiers with `requiresNoAlerts`). */
  hasRecentAlerts?: boolean;
}

export interface RampLimits {
  /** Index of the tier in `config.tiers`, or -1 when not connected. */
  tierIndex: number;
  daysConnected: number;
  /** Ceilings after throttle. */
  maxNewConversationsPerDay: number;
  maxMessagesPerMinute: number;
  /** New conversations/day above which the router prefers another number (60% of ceiling). */
  routingNewConversationsPerDay: number;
  /**
   * Connected, but throttle_factor rounded a ceiling down to 0: the number is
   * silently stopped. The Number Guard should record it in instance_health_events.
   */
  throttledToZero: boolean;
}

const DAY_MS = 86_400_000;

function assertConfig(config: RampConfig): void {
  if (config.tiers.length === 0 || config.tiers[0]!.fromDay !== 0) throw new Error('ramp: first tier must start at day 0');
  for (let i = 1; i < config.tiers.length; i++) {
    if (config.tiers[i]!.fromDay <= config.tiers[i - 1]!.fromDay) throw new Error('ramp: tiers must be sorted by fromDay');
  }
  if (!(config.routingThreshold > 0 && config.routingThreshold <= 1)) throw new Error('ramp: routingThreshold must be in (0, 1]');
}

function clampThrottle(f: number | undefined): number {
  if (f === undefined || Number.isNaN(f)) return 1;
  return Math.min(1, Math.max(0, f));
}

/** Limits that apply to an instance right now. */
export function getRampLimits(input: RampInput, config: RampConfig = DEFAULT_RAMP): RampLimits {
  assertConfig(config);
  if (!input.connectedSince) {
    return {
      tierIndex: -1,
      daysConnected: 0,
      maxNewConversationsPerDay: 0,
      maxMessagesPerMinute: 0,
      routingNewConversationsPerDay: 0,
      throttledToZero: false,
    };
  }
  const daysConnected = Math.max(0, Math.floor((input.now.getTime() - input.connectedSince.getTime()) / DAY_MS));
  let tierIndex = 0;
  config.tiers.forEach((tier, i) => {
    if (daysConnected >= tier.fromDay && !(tier.requiresNoAlerts && input.hasRecentAlerts)) tierIndex = i;
  });
  const tier = config.tiers[tierIndex]!;
  const f = clampThrottle(input.throttleFactor);
  const maxNewConversationsPerDay = Math.floor(tier.maxNewConversationsPerDay * f);
  const maxMessagesPerMinute = Math.floor(tier.maxMessagesPerMinute * f);
  return {
    tierIndex,
    daysConnected,
    maxNewConversationsPerDay,
    maxMessagesPerMinute,
    routingNewConversationsPerDay: Math.floor(maxNewConversationsPerDay * config.routingThreshold),
    throttledToZero: maxNewConversationsPerDay === 0 || maxMessagesPerMinute === 0,
  };
}

/** Hard ceiling: may this instance start one more new conversation today? */
export function canStartNewConversation(newConversationsToday: number, limits: RampLimits): boolean {
  return newConversationsToday < limits.maxNewConversationsPerDay;
}

/** Hard ceiling: may this instance send one more message in the current minute? */
export function canSendMessage(messagesInLastMinute: number, limits: RampLimits): boolean {
  return messagesInLastMinute < limits.maxMessagesPerMinute;
}

/** Routing: true while the instance is below 60% of its daily ceiling and should receive new leads. */
export function isAvailableForNewLeads(newConversationsToday: number, limits: RampLimits): boolean {
  return newConversationsToday < limits.routingNewConversationsPerDay;
}

export interface RoutableInstance {
  id: string;
  limits: RampLimits;
  newConversationsToday: number;
}

/**
 * Picks the instance for a new lead: among those under the routing threshold,
 * the one with the lowest load (count / ceiling). Null when none is available
 * (the lead waits in the queue).
 */
export function pickInstanceForNewLead<T extends RoutableInstance>(instances: readonly T[]): T | null {
  let best: T | null = null;
  let bestLoad = Infinity;
  for (const inst of instances) {
    if (!isAvailableForNewLeads(inst.newConversationsToday, inst.limits)) continue;
    const load = inst.newConversationsToday / inst.limits.maxNewConversationsPerDay;
    if (load < bestLoad) {
      best = inst;
      bestLoad = load;
    }
  }
  return best;
}
