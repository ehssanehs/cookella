/**
 * Role-based permission model for the Cookella admin/CMS (PRD section 23.1).
 *
 * Every administrative write in the admin repositories calls
 * `assertAdminPermission(actor, permission)` before touching the database.
 * Permissions are granted explicitly per role, least privilege first:
 *
 *  - `super_admin` and `content_admin` may change runtime configuration
 *    (`config.write`) — access restrictions, AI limits and quotas.
 *  - `super_admin`, `content_admin` and `editor` may manage homepage modules
 *    and featured overrides (`homepage.write`).
 *  - `super_admin`, `content_admin`, `editor` and `translator` may edit SEO
 *    metadata (`seo.write`); translators localize per-locale metadata.
 *  - `super_admin`, `content_admin`, `editor` and `moderator` may manage the
 *    publication workflow and move submissions through it
 *    (`workflow.write`).
 *  - `support` and `creator_manager` are read-only.
 *  - `user` and `creator` have no administrative permissions at all.
 *
 * Unknown roles are treated as having no permissions, so a corrupt or forged
 * role string can never escalate access. The check is pure and runs on every
 * call; it does not cache decisions.
 */

/** Every role value accepted by `users.role` in migration 0001. */
export const ADMIN_ROLES = [
  'user',
  'creator',
  'support',
  'translator',
  'moderator',
  'editor',
  'content_admin',
  'creator_manager',
  'super_admin',
] as const;

export type AdminRole = (typeof ADMIN_ROLES)[number];

/** Administrative capabilities checked by the admin repositories. */
export const ADMIN_PERMISSIONS = [
  'config.read',
  'config.write',
  'homepage.read',
  'homepage.write',
  'seo.read',
  'seo.write',
  'workflow.read',
  'workflow.write',
  'audit.read',
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

const ALL_PERMISSIONS: readonly AdminPermission[] = Object.freeze([
  ...ADMIN_PERMISSIONS,
]);

/** Static role -> permission matrix. Frozen so callers cannot mutate it. */
export const ROLE_PERMISSIONS: Readonly<
  Record<AdminRole, readonly AdminPermission[]>
> = Object.freeze({
  user: Object.freeze([] as AdminPermission[]),
  creator: Object.freeze([] as AdminPermission[]),
  support: Object.freeze(['homepage.read', 'seo.read'] as AdminPermission[]),
  translator: Object.freeze([
    'homepage.read',
    'seo.read',
    'seo.write',
    'workflow.read',
  ] as AdminPermission[]),
  moderator: Object.freeze([
    'homepage.read',
    'workflow.read',
    'workflow.write',
  ] as AdminPermission[]),
  editor: Object.freeze([
    'homepage.read',
    'homepage.write',
    'seo.read',
    'seo.write',
    'workflow.read',
    'workflow.write',
  ] as AdminPermission[]),
  content_admin: ALL_PERMISSIONS,
  creator_manager: Object.freeze(['homepage.read'] as AdminPermission[]),
  super_admin: ALL_PERMISSIONS,
});

/**
 * The acting administrator: the authenticated user's id and role. Repositories
 * never accept a bare role string so a caller must be explicit about who is
 * performing the change (the id is recorded in `audit_log.actor_id`).
 */
export interface AdminActor {
  readonly id: number;
  readonly role: AdminRole | string;
}

/** Raised when an actor lacks the permission required for an operation. */
export class AdminAuthorizationError extends Error {
  readonly code: 'FORBIDDEN';

  constructor(message: string) {
    super(message);
    this.name = 'AdminAuthorizationError';
    this.code = 'FORBIDDEN';
  }
}

/** Type guard for `AdminAuthorizationError`. */
export function isAdminAuthorizationError(
  error: unknown,
): error is AdminAuthorizationError {
  return error instanceof AdminAuthorizationError;
}

/** True when `value` is one of the roles declared by the schema. */
export function isAdminRole(value: unknown): value is AdminRole {
  return (
    typeof value === 'string' &&
    (ADMIN_ROLES as readonly string[]).includes(value)
  );
}

/** True when `value` is a declared admin permission. */
export function isAdminPermission(value: unknown): value is AdminPermission {
  return (
    typeof value === 'string' &&
    (ADMIN_PERMISSIONS as readonly string[]).includes(value)
  );
}

/**
 * Pure permission check. `role` may be any untrusted value; unknown roles and
 * non-strings simply have no permissions.
 */
export function hasAdminPermission(
  role: unknown,
  permission: AdminPermission | string,
): boolean {
  if (!isAdminRole(role) || !isAdminPermission(permission)) return false;
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** All permissions granted to a role, or an empty list for unknown roles. */
export function permissionsForRole(role: unknown): readonly AdminPermission[] {
  return isAdminRole(role) ? ROLE_PERMISSIONS[role] : Object.freeze([]);
}

/**
 * Asserts that `actor` is a well-formed administrator holding `permission`.
 * Throws `AdminAuthorizationError` (code `FORBIDDEN`) otherwise. The message
 * names the permission and the role but never any credential material.
 */
export function assertAdminPermission(
  actor: unknown,
  permission: AdminPermission,
): asserts actor is AdminActor {
  const candidate =
    actor !== null && typeof actor === 'object'
      ? (actor as { id?: unknown; role?: unknown })
      : null;

  if (
    candidate === null ||
    typeof candidate.id !== 'number' ||
    !Number.isInteger(candidate.id) ||
    candidate.id <= 0 ||
    typeof candidate.role !== 'string'
  ) {
    throw new AdminAuthorizationError(
      `An authenticated administrator is required for ${permission}.`,
    );
  }

  if (!hasAdminPermission(candidate.role, permission)) {
    throw new AdminAuthorizationError(
      `Role "${candidate.role}" is not allowed to perform ${permission}.`,
    );
  }
}
