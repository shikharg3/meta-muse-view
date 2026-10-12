import { randomUUID } from "node:crypto";
import { desc } from "drizzle-orm";
import { getCookie } from "@tanstack/react-start/server";
import { db, schema } from "@/db/client";
import { SESSION_COOKIE, verifySession } from "@/lib/auth/session";
import {
  findUserById,
  provisionFederatedUser,
  toPublicUser,
  listAllUsers,
  setUserStatus,
  setUserRole,
  deleteUser,
  setUserPassword,
  isAdmin,
  isSuperadmin,
  type PublicUser,
  type AdminUser,
  type UserStatus,
  type UserRole,
} from "@/lib/auth/users";
import { roleChangeError } from "@/lib/auth/roles";
import { actorContext } from "@/lib/auth/actor";
import { ForbiddenError, UnauthorizedError } from "@/lib/auth/errors";

/**
 * Resolve the signed-in user — from the HTTP API's actor context when there is one, otherwise from
 * the session cookie (fresh role/status from the DB either way).
 *
 * The actor branch is what lets every guard below, and every `audit()` call, serve both the
 * in-repo TanStack UI and the Base44 frontend without forking. `getCookie()` is only reachable
 * inside a server-fn request context, which the HTTP API does not have; see `lib/auth/actor.ts`.
 */
export async function currentUser(): Promise<PublicUser | null> {
  const ctx = actorContext();
  if (ctx) return ctx.actor;
  const session = verifySession(getCookie(SESSION_COOKIE));
  if (!session) return null;
  const u = await findUserById(session.uid);
  return u ? toPublicUser(u) : null;
}

/** Throw unless the caller is an approved admin — for sensitive (settings/reset/mapping) fns. */
export async function requireAdmin(): Promise<PublicUser> {
  const me = await currentUser();
  if (!me || !isAdmin(me.role)) throw new ForbiddenError("Forbidden: admin access required.");
  return me;
}

/**
 * Throw unless the caller is signed in AND approved — the floor for pages a `member` may use.
 *
 * Status is checked here, unlike `requireAdmin`, because this is the only guard a non-admin ever
 * clears: a pending or rejected account has a valid session cookie and would otherwise walk
 * straight in. `requireAdmin` gets away without it only because status and role move together for
 * admins — no approval flow ever leaves a pending user holding `admin`.
 */
export async function requireApproved(): Promise<PublicUser> {
  const me = await currentUser();
  if (!me || me.status !== "approved") {
    throw new ForbiddenError("Forbidden: approved access required.");
  }
  return me;
}

/** Throw unless the caller is a superadmin — for cross-user chat history + finance. */
export async function requireSuperadmin(): Promise<PublicUser> {
  const me = await currentUser();
  if (!me || !isSuperadmin(me.role)) {
    throw new ForbiddenError("Forbidden: superadmin access required.");
  }
  return me;
}

/**
 * Throw unless somebody is signed in, and return their id.
 *
 * Every conversations op filters by owner, so this is the ownership key rather than a permission
 * check — a signed-in member legitimately reads their own chat history. Previously a private
 * `requireUid()` inside `src/lib/api/conversations.ts`, i.e. in the transport layer, where the
 * HTTP API could not reach it.
 */
export async function requireUser(): Promise<PublicUser> {
  const me = await currentUser();
  if (!me) throw new UnauthorizedError();
  return me;
}

/** Record an admin action against the current user. */
export async function audit(action: string, detail: string): Promise<void> {
  const me = await currentUser();
  await db
    .insert(schema.auditLog)
    .values({ id: randomUUID(), actorEmail: me?.email ?? "system", action, detail });
}

export interface AuditEntry {
  id: string;
  actorEmail: string;
  action: string;
  detail: string;
  createdAt: string;
}

export async function listUsersForAdmin(): Promise<{ users: AdminUser[] } | { error: string }> {
  const me = await currentUser();
  if (!me || !isAdmin(me.role)) return { error: "Forbidden" };
  return { users: await listAllUsers() };
}

export async function updateUserStatus(
  id: string,
  status: UserStatus,
): Promise<{ ok: boolean; error?: string }> {
  const me = await currentUser();
  if (!me || !isAdmin(me.role)) return { ok: false, error: "Forbidden" };
  if (me.id === id && status !== "approved")
    return { ok: false, error: "You can't change your own access." };
  const target = (await listAllUsers()).find((u) => u.id === id);
  if (target?.role === "superadmin" && !isSuperadmin(me.role))
    return { ok: false, error: "Only a superadmin can change a superadmin's access." };
  await setUserStatus(id, status);
  await audit(`user.${status}`, `${status} ${target?.email ?? id}`);
  return { ok: true };
}

export async function updateUserRole(
  id: string,
  role: UserRole,
): Promise<{ ok: boolean; error?: string }> {
  const me = await currentUser();
  if (!me) return { ok: false, error: "Forbidden" };
  const target = (await listAllUsers()).find((u) => u.id === id);
  // Every rule lives in `roleChangeError`, which is pure and unit-tested. This fn only supplies the
  // actor and target it had to read from the session and the database.
  const error = roleChangeError({
    actorId: me.id,
    actorRole: me.role,
    targetId: id,
    targetRole: target?.role,
    targetEnvPinned: target?.envPinned ?? false,
    nextRole: role,
  });
  if (error) return { ok: false, error };
  await setUserRole(id, role);
  await audit("user.role", `set ${target?.email ?? id} to ${role}`);
  return { ok: true };
}

export async function removeUser(id: string): Promise<{ ok: boolean; error?: string }> {
  const me = await currentUser();
  if (!me || !isAdmin(me.role)) return { ok: false, error: "Forbidden" };
  if (me.id === id) return { ok: false, error: "You can't delete your own account." };
  const target = (await listAllUsers()).find((u) => u.id === id);
  if (target?.role === "superadmin" && !isSuperadmin(me.role))
    return { ok: false, error: "Only a superadmin can delete a superadmin." };
  await deleteUser(id);
  await audit("user.delete", `deleted ${target?.email ?? id}`);
  return { ok: true };
}

/** The DOT Analytics console's three roles, as the staff row records them. */
export type ConsoleRole = "superadmin" | "admin" | "member";

/**
 * Give an address one of the DOT Analytics roles — the role switch on the admin console's Users
 * page: `superadmin` (super admin), `admin`, or `member` (no console).
 *
 * That console is gated twice: Base44's `admin` role (the `staff` function checks it) and an
 * approved admin or superadmin row here (`requireAdmin`). Base44's `app-users` function calls this
 * FIRST, as the acting admin, and changes the Base44 role only once this has agreed — so the role
 * rules (`roleChangeError`: no self-change, superadmin granted or removed only by a superadmin)
 * hold for the console too, and every change is audited here.
 *
 * Making someone an admin or super admin provisions the row if the address has never called the
 * API and approves it. Making them a member leaves the row's approval alone. Both sides of the
 * console's gate move together on purpose: this row is also MetaConsole's, so the role someone has
 * here is the role they have there.
 */
export async function updateConsoleRole(
  email: string,
  role: ConsoleRole,
): Promise<{ ok: boolean; error?: string }> {
  const me = await currentUser();
  if (!me || !isAdmin(me.role)) return { ok: false, error: "Forbidden" };
  const address = email.trim().toLowerCase();
  if (address === me.email.toLowerCase())
    return { ok: false, error: "You can't change your own role." };

  let target = (await listAllUsers()).find((u) => u.email === address) ?? null;
  if (!target && role !== "member") {
    const row = await provisionFederatedUser(address);
    if (!row) return { ok: false, error: "That is not a valid email address." };
    target = { ...toPublicUser(row), lastLoginAt: null, createdAt: "", envPinned: false };
  }
  if (!target) {
    // Never called the API, so there is no staff role here to remove: only Base44's role moves.
    await audit("console.role", `set ${address} to member`);
    return { ok: true };
  }

  if (target.role !== role) {
    const error = roleChangeError({
      actorId: me.id,
      actorRole: me.role,
      targetId: target.id,
      targetRole: target.role,
      targetEnvPinned: target.envPinned,
      nextRole: role,
    });
    if (error) return { ok: false, error };
    await setUserRole(target.id, role);
  }
  if (role !== "member" && target.status !== "approved") {
    if (isSuperadmin(target.role) && !isSuperadmin(me.role)) {
      return { ok: false, error: "Only a superadmin can change a superadmin's access." };
    }
    await setUserStatus(target.id, "approved");
  }
  await audit("console.role", `set ${address} to ${role}`);
  return { ok: true };
}

/** Superadmin-only: overwrite another user's password (e.g. a locked-out teammate). */
export async function resetUserPassword(
  id: string,
  newPassword: string,
): Promise<{ ok: boolean; error?: string }> {
  const me = await currentUser();
  if (!me || !isSuperadmin(me.role))
    return { ok: false, error: "Only a superadmin can reset passwords." };
  const target = (await listAllUsers()).find((u) => u.id === id);
  if (!target) return { ok: false, error: "Unknown user." };
  const r = await setUserPassword(id, newPassword);
  if (!r.ok) return r;
  await audit("user.password_reset", `reset password for ${target.email}`);
  return { ok: true };
}

export async function listAuditLog(): Promise<{ entries: AuditEntry[] } | { error: string }> {
  const me = await currentUser();
  if (!me || !isAdmin(me.role)) return { error: "Forbidden" };
  const rows = await db
    .select()
    .from(schema.auditLog)
    .orderBy(desc(schema.auditLog.createdAt))
    .limit(100);
  return {
    entries: rows.map((r) => ({
      id: r.id,
      actorEmail: r.actorEmail,
      action: r.action,
      detail: r.detail,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}
