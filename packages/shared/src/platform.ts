/** Platform administration: institutions (tenants), super admin, audit trail. */

/** `suspended`: its users cannot log in, the agent and sending stop. */
export const TENANT_STATUSES = ['active', 'suspended'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

/** Well-known audit actions (free text is allowed too). */
export const AUDIT_ACTIONS = [
  'platform.login',
  'platform.login_failed',
  'tenant.enter',
  'tenant.create',
  'tenant.update',
  'tenant.suspend',
  'tenant.reactivate',
  'tenant.master_create',
  'user.invite',
  'user.update',
  'user.deactivate',
  'user.password_change',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const PASSWORD_MIN_LENGTH = 12;

/**
 * Strong password: >= 12 chars with lower, upper, digit and symbol. Returns the
 * failed rules (empty = ok).
 */
export function passwordProblems(password: string): string[] {
  const p: string[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) p.push(`at least ${PASSWORD_MIN_LENGTH} characters`);
  if (!/[a-z]/.test(password)) p.push('a lowercase letter');
  if (!/[A-Z]/.test(password)) p.push('an uppercase letter');
  if (!/\d/.test(password)) p.push('a digit');
  if (!/[^A-Za-z0-9]/.test(password)) p.push('a symbol');
  return p;
}

export const isStrongPassword = (password: string): boolean => passwordProblems(password).length === 0;

/** Single-use e-mail links (table auth_tokens). */
export const AUTH_TOKEN_KINDS = ['password_reset', 'invite'] as const;
export type AuthTokenKind = (typeof AUTH_TOKEN_KINDS)[number];
