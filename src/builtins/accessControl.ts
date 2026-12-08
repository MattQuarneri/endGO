import { matchMiddlewarePattern } from '../middleware.js';
import { normalizePath } from '../routers/shared.js';
import type { endGOMiddleware, MiddlewareContext, Requestor } from '../types.js';

export type DefaultAccessPolicy = 'allow' | 'deny';

export interface AccessConstraint {
  policy?: string;
  auth?: boolean;
  denyAll?: boolean;
  roles?: readonly string[];
  permissions?: readonly string[];
  users?: readonly string[];
  domains?: readonly string[];
  ips?: readonly string[];
  localhost?: boolean;
  denyReason?: string;
}

export interface AccessRule extends AccessConstraint {
  endpoint: string;
  methods?: readonly string[];
}

export type McpOperationKind = 'tool' | 'resource' | 'prompt';

export interface McpAccessRule extends AccessConstraint {
  target: string;
}

export interface McpAccessSection {
  defaultPolicy?: DefaultAccessPolicy;
  public?: readonly string[];
  rules?: readonly McpAccessRule[];
}

export interface AccessControlPolicy {
  defaultPolicy?: DefaultAccessPolicy;
  public?: readonly string[];
  bypass?: readonly string[];
  policies?: Readonly<Record<string, AccessConstraint>>;
  rules?: readonly AccessRule[];
  mcp?: McpAccessSection;
}

export interface McpOperationTarget {
  kind: McpOperationKind;
  name: string;
  policy?: string;
  httpBinding?: {
    path: string;
    method?: string;
  };
}

export type AccessDenyCode =
  | 'unauthenticated'
  | 'role_required'
  | 'permission_required'
  | 'domain_not_allowed'
  | 'email_required'
  | 'user_not_allowed'
  | 'ip_not_allowed'
  | 'policy_denied'
  | 'default_deny';

export interface AccessDecision {
  allowed: boolean;
  status?: 401 | 403;
  code?: AccessDenyCode;
  reason?: string;
  rule?: AccessRule | McpAccessRule;
}

export interface AccessSubject {
  requestor: Requestor<any, any, any>;
  ip?: string;
  peerIp?: string;
}

export interface AccessControlOptions {
  getUserId?: (user: unknown) => string | undefined;
  getUserEmail?: (user: unknown) => string | undefined;
  resolvePeerIp?: (context: MiddlewareContext) => string | undefined;
  onDeny?: (
    decision: AccessDecision,
    context: MiddlewareContext
  ) => Response | Promise<Response>;
}

export type PolicySource =
  | AccessControlPolicy
  | ((context: MiddlewareContext) => AccessControlPolicy | Promise<AccessControlPolicy>);

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeRequestPath(pathname: string): string {
  const decoded = safeDecodeURIComponent(pathname).replace(/\/{2,}/g, '/');
  return normalizePath(decoded);
}

function normalizeIp(ip: string | undefined): string {
  if (!ip) return '';
  let normalized = ip.split(',')[0]?.trim().replace(/^for=/i, '').replace(/^"|"$/g, '') ?? '';
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized.startsWith('::ffff:')) {
    normalized = normalized.slice(7);
  }
  return normalized.toLowerCase();
}

function isLocalIp(ip: string | undefined): boolean {
  const normalized = normalizeIp(ip);
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function defaultGetUserId(user: unknown): string | undefined {
  if (!user || typeof user !== 'object') return undefined;
  const record = user as Record<string, unknown>;
  const id = record.id ?? record.uid;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function defaultGetUserEmail(user: unknown): string | undefined {
  if (!user || typeof user !== 'object') return undefined;
  const record = user as Record<string, unknown>;
  return typeof record.email === 'string' && record.email.length > 0
    ? record.email
    : undefined;
}

function emailMatchesDomains(email: string | undefined, domains: readonly string[]): boolean {
  if (!email) return false;
  const atIndex = email.lastIndexOf('@');
  if (atIndex <= 0) return false;
  const emailDomain = email.slice(atIndex + 1).trim().toLowerCase();
  if (!emailDomain) return false;

  return domains.some((raw) => {
    const domain = raw.trim().toLowerCase().replace(/^@/, '');
    if (!domain) return false;
    return emailDomain === domain || emailDomain.endsWith(`.${domain}`);
  });
}

function matchesWildcardTarget(pattern: string, target: string): boolean {
  if (pattern === '*') return true;
  const normalizedPattern = pattern.trim().toLowerCase();
  const normalizedTarget = target.trim().toLowerCase();
  if (normalizedPattern === normalizedTarget) return true;

  if (!normalizedPattern.includes('*')) {
    return false;
  }

  const escaped = normalizedPattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(normalizedTarget);
}

function matchesBypass(bypass: readonly string[] | undefined, peerIp: string | undefined): boolean {
  if (!bypass || bypass.length === 0 || !peerIp) return false;
  const normalizedPeer = normalizeIp(peerIp);
  if (!normalizedPeer) return false;

  return bypass.some((entry) => {
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) return false;
    if (trimmed === 'localhost') return isLocalIp(normalizedPeer);
    return normalizeIp(trimmed) === normalizedPeer;
  });
}

function hasIdentityConstraint(constraint: AccessConstraint): boolean {
  return Boolean(
    constraint.auth ||
      (constraint.roles && constraint.roles.length > 0) ||
      (constraint.permissions && constraint.permissions.length > 0) ||
      (constraint.users && constraint.users.length > 0) ||
      (constraint.domains && constraint.domains.length > 0)
  );
}

function evaluateConstraint(
  policy: AccessControlPolicy,
  constraint: AccessConstraint,
  subject: AccessSubject,
  options: Pick<AccessControlOptions, 'getUserId' | 'getUserEmail'>,
  ruleRef?: AccessRule | McpAccessRule
): AccessDecision {
  if (constraint.policy) {
    const named = policy.policies?.[constraint.policy];
    if (!named) {
      return {
        allowed: false,
        status: 403,
        code: 'policy_denied',
        reason: constraint.denyReason ?? `Unknown access policy: ${constraint.policy}`,
        rule: ruleRef,
      };
    }
    const namedDecision = evaluateConstraint(policy, named, subject, options, ruleRef);
    if (!namedDecision.allowed) {
      return {
        ...namedDecision,
        reason: constraint.denyReason ?? namedDecision.reason,
      };
    }
  }

  if (constraint.denyAll) {
    return {
      allowed: false,
      status: 403,
      code: 'policy_denied',
      reason: constraint.denyReason ?? 'Access denied by policy',
      rule: ruleRef,
    };
  }

  if (constraint.localhost && isLocalIp(subject.peerIp)) {
    return { allowed: true };
  }

  const ips = constraint.ips ?? [];
  if (ips.length > 0) {
    const clientIp = normalizeIp(subject.peerIp ?? subject.ip);
    const ipAllowed = Boolean(clientIp) && ips.some((ip) => normalizeIp(ip) === clientIp);
    if (!ipAllowed) {
      return {
        allowed: false,
        status: 403,
        code: 'ip_not_allowed',
        reason: constraint.denyReason ?? 'IP address is not allowed',
        rule: ruleRef,
      };
    }
  }

  const needsAuth = hasIdentityConstraint(constraint);
  const user = subject.requestor.user;
  if (needsAuth && (user === null || user === undefined)) {
    return {
      allowed: false,
      status: 401,
      code: 'unauthenticated',
      reason: constraint.denyReason ?? 'Authentication required',
      rule: ruleRef,
    };
  }

  const getUserId = options.getUserId ?? defaultGetUserId;
  const getUserEmail = options.getUserEmail ?? defaultGetUserEmail;
  const userId = getUserId(user);
  const users = constraint.users ?? [];
  const roles = constraint.roles ?? [];
  const permissions = constraint.permissions ?? [];
  const domains = constraint.domains ?? [];

  // Explicit user allowlist acts as an OR escape hatch for identity constraints
  if (users.length > 0 && userId && users.includes(userId)) {
    return { allowed: true };
  }

  const hasOtherIdentityChecks = roles.length > 0 || permissions.length > 0 || domains.length > 0;
  if (users.length > 0 && !hasOtherIdentityChecks) {
    return {
      allowed: false,
      status: 403,
      code: 'user_not_allowed',
      reason: constraint.denyReason ?? 'User is not allowed',
      rule: ruleRef,
    };
  }

  if (roles.length > 0) {
    const requestorRoles = subject.requestor.roles.map((r) => r.toLowerCase());
    const roleAllowed = roles.some((role) => requestorRoles.includes(role.toLowerCase()));
    if (!roleAllowed) {
      return {
        allowed: false,
        status: 403,
        code: 'role_required',
        reason: constraint.denyReason ?? `Requires one of roles: ${roles.join(', ')}`,
        rule: ruleRef,
      };
    }
  }

  if (permissions.length > 0) {
    const permAllowed = permissions.every((perm) =>
      subject.requestor.permissions.includes(perm)
    );
    if (!permAllowed) {
      return {
        allowed: false,
        status: 403,
        code: 'permission_required',
        reason: constraint.denyReason ?? `Requires permissions: ${permissions.join(', ')}`,
        rule: ruleRef,
      };
    }
  }

  if (domains.length > 0) {
    const email = getUserEmail(user);
    if (!email) {
      return {
        allowed: false,
        status: 403,
        code: 'email_required',
        reason: constraint.denyReason ?? 'Verified email is required',
        rule: ruleRef,
      };
    }
    if (!emailMatchesDomains(email, domains)) {
      return {
        allowed: false,
        status: 403,
        code: 'domain_not_allowed',
        reason: constraint.denyReason ?? `Email domain is not allowed`,
        rule: ruleRef,
      };
    }
  }

  return { allowed: true };
}

/**
 * Validates a parsed `accessControl.json` object fail-closed at load time.
 */
export function validateAccessControlPolicy(input: unknown): AccessControlPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('accessControl policy must be a JSON object');
  }
  const obj = input as Record<string, unknown>;

  if (obj.defaultPolicy !== undefined && obj.defaultPolicy !== 'allow' && obj.defaultPolicy !== 'deny') {
    throw new Error('accessControl.defaultPolicy must be "allow" or "deny"');
  }
  if (obj.public !== undefined && (!Array.isArray(obj.public) || !obj.public.every((p) => typeof p === 'string'))) {
    throw new Error('accessControl.public must be an array of strings');
  }
  if (obj.bypass !== undefined && (!Array.isArray(obj.bypass) || !obj.bypass.every((b) => typeof b === 'string'))) {
    throw new Error('accessControl.bypass must be an array of strings');
  }
  if (obj.rules !== undefined) {
    if (!Array.isArray(obj.rules)) {
      throw new Error('accessControl.rules must be an array');
    }
    for (const rule of obj.rules) {
      if (!rule || typeof rule !== 'object' || typeof (rule as any).endpoint !== 'string' || !(rule as any).endpoint.trim()) {
        throw new Error('Each accessControl rule must define a non-empty string "endpoint"');
      }
    }
  }
  if (obj.mcp !== undefined) {
    if (!obj.mcp || typeof obj.mcp !== 'object' || Array.isArray(obj.mcp)) {
      throw new Error('accessControl.mcp must be an object');
    }
    const mcp = obj.mcp as Record<string, unknown>;
    if (mcp.rules !== undefined) {
      if (!Array.isArray(mcp.rules)) {
        throw new Error('accessControl.mcp.rules must be an array');
      }
      for (const rule of mcp.rules) {
        if (!rule || typeof rule !== 'object' || typeof (rule as any).target !== 'string' || !(rule as any).target.trim()) {
          throw new Error('Each accessControl.mcp rule must define a non-empty string "target"');
        }
      }
    }
  }

  return obj as AccessControlPolicy;
}

/**
 * Pure HTTP access-control evaluator.
 */
export function evaluateAccessControl(
  policy: AccessControlPolicy,
  pathname: string,
  method: string,
  subject: AccessSubject,
  options: Pick<AccessControlOptions, 'getUserId' | 'getUserEmail'> = {}
): AccessDecision {
  const normalizedPath = normalizeRequestPath(pathname);
  const upperMethod = method.toUpperCase();

  if (matchesBypass(policy.bypass, subject.peerIp)) {
    return { allowed: true };
  }

  if (policy.public?.some((pattern) => matchMiddlewarePattern(pattern, normalizedPath))) {
    return { allowed: true };
  }

  const matchedRules = (policy.rules ?? []).filter((rule) => {
    if (!matchMiddlewarePattern(rule.endpoint, normalizedPath)) {
      return false;
    }
    if (rule.methods && rule.methods.length > 0) {
      return rule.methods.some((m) => m.toUpperCase() === upperMethod);
    }
    return true;
  });

  if (matchedRules.length === 0) {
    if (policy.defaultPolicy === 'deny') {
      if (subject.requestor.user === null || subject.requestor.user === undefined) {
        return {
          allowed: false,
          status: 401,
          code: 'unauthenticated',
          reason: 'Authentication required',
        };
      }
      return {
        allowed: false,
        status: 403,
        code: 'default_deny',
        reason: 'Access denied by default policy',
      };
    }
    return { allowed: true };
  }

  for (const rule of matchedRules) {
    const decision = evaluateConstraint(policy, rule, subject, options, rule);
    if (!decision.allowed) {
      return decision;
    }
  }

  return { allowed: true };
}

/**
 * Pure MCP access-control evaluator.
 * Automatically inherits matching HTTP `rules` when `target.httpBinding` is set,
 * enforces any declared named `target.policy`, and enforces all matching `mcp.rules`.
 */
export function evaluateMcpAccess(
  policy: AccessControlPolicy,
  target: McpOperationTarget,
  subject: AccessSubject,
  options: Pick<AccessControlOptions, 'getUserId' | 'getUserEmail'> = {}
): AccessDecision {
  if (matchesBypass(policy.bypass, subject.peerIp)) {
    return { allowed: true };
  }

  const targetKey = `${target.kind}:${target.name}`;
  const mcpSection = policy.mcp;

  if (mcpSection?.public?.some((pattern) => matchesWildcardTarget(pattern, targetKey))) {
    return { allowed: true };
  }

  let matchedAnyConstraint = false;

  // 1. Inherit matching HTTP rules if bound to an HTTP endpoint
  if (target.httpBinding) {
    const normalizedPath = normalizeRequestPath(target.httpBinding.path);
    const upperMethod = (target.httpBinding.method ?? 'POST').toUpperCase();
    const httpRules = (policy.rules ?? []).filter((rule) => {
      if (!matchMiddlewarePattern(rule.endpoint, normalizedPath)) return false;
      if (rule.methods && rule.methods.length > 0) {
        return rule.methods.some((m) => m.toUpperCase() === upperMethod);
      }
      return true;
    });

    for (const rule of httpRules) {
      matchedAnyConstraint = true;
      const decision = evaluateConstraint(policy, rule, subject, options, rule);
      if (!decision.allowed) return decision;
    }
  }

  // 2. Enforce named policy declared on the MCP operation
  if (target.policy) {
    matchedAnyConstraint = true;
    const decision = evaluateConstraint(policy, { policy: target.policy }, subject, options);
    if (!decision.allowed) return decision;
  }

  // 3. Enforce all matching MCP target rules
  const mcpRules = (mcpSection?.rules ?? []).filter((rule) =>
    matchesWildcardTarget(rule.target, targetKey)
  );
  for (const rule of mcpRules) {
    matchedAnyConstraint = true;
    const decision = evaluateConstraint(policy, rule, subject, options, rule);
    if (!decision.allowed) return decision;
  }

  // 4. Fallback to MCP defaultPolicy -> root defaultPolicy -> 'deny'
  if (!matchedAnyConstraint) {
    const effectiveDefault = mcpSection?.defaultPolicy ?? policy.defaultPolicy ?? 'deny';
    if (effectiveDefault === 'deny') {
      if (subject.requestor.user === null || subject.requestor.user === undefined) {
        return {
          allowed: false,
          status: 401,
          code: 'unauthenticated',
          reason: 'Authentication required',
        };
      }
      return {
        allowed: false,
        status: 403,
        code: 'default_deny',
        reason: 'MCP operation denied by default policy',
      };
    }
  }

  return { allowed: true };
}

/**
 * Declarative `accessControl.json` middleware for endGO.
 */
export function accessControl(
  source: PolicySource,
  options: AccessControlOptions = {}
): endGOMiddleware {
  const staticPolicy = typeof source === 'function'
    ? null
    : validateAccessControlPolicy(source);

  return async (context, next) => {
    const policy =
      typeof source === 'function'
        ? validateAccessControlPolicy(await source(context))
        : staticPolicy!;
    const subject: AccessSubject = {
      requestor: context.requestor,
      ip: context.request.resolved.ip,
      peerIp: options.resolvePeerIp?.(context),
    };

    const decision = evaluateAccessControl(
      policy,
      context.request.resolved.url.pathname,
      context.request.resolved.method,
      subject,
      options
    );

    if (!decision.allowed) {
      if (options.onDeny) {
        return options.onDeny(decision, context);
      }
      const status = decision.status ?? 403;
      return context.server.reply(status, {
        error: status === 401 ? 'Unauthorized' : 'Forbidden',
        code: decision.code,
        reason: decision.reason,
      });
    }

    return next();
  };
}
