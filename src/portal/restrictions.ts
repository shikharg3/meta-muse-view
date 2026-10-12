import { AsyncLocalStorage } from "node:async_hooks";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db/client";

/**
 * Clients, Brands and campaigns a super admin has withheld from the other admins
 * (`console_restrictions`), as the PORTAL applies them.
 *
 * A client's own members never lose anything here — restricting is about the agency's staff, not
 * the customer. What changes is the portal of a STAFF login that is not a superadmin: an admin who
 * also has a portal login (most of them, to see what a client sees) stops seeing restricted items
 * there too, and so does an admin previewing a client ("View as client"). Without both, the admin
 * console would hide a restricted client while its numbers stayed one click away.
 */

export type RestrictionKind = "client" | "brand" | "campaign";
export const RESTRICTION_KINDS: readonly RestrictionKind[] = ["client", "brand", "campaign"];

/** Each level as restricted EXPLICITLY. A campaign is restricted through any of the three. */
export interface Restrictions {
  /** `brands.id` — a whole client. */
  clients: ReadonlySet<string>;
  /** A Brand's global group id (`<owner>:<key>`). */
  brands: ReadonlySet<string>;
  campaigns: ReadonlySet<string>;
}

export const isUnrestricted = (r: Restrictions): boolean =>
  r.clients.size === 0 && r.brands.size === 0 && r.campaigns.size === 0;

export async function loadRestrictions(): Promise<Restrictions> {
  const rows = await db
    .select({
      kind: schema.consoleRestrictions.kind,
      targetId: schema.consoleRestrictions.targetId,
    })
    .from(schema.consoleRestrictions);
  const of = (kind: RestrictionKind) =>
    new Set(rows.filter((r) => r.kind === kind).map((r) => r.targetId));
  return { clients: of("client"), brands: of("brand"), campaigns: of("campaign") };
}

/**
 * Whether one campaign, as ONE client covers it, is restricted. Per client on purpose: a campaign
 * on an account two clients share is withheld through the restricted one and still reachable
 * through the other, exactly as grants work.
 */
export function restrictedUnder(
  r: Restrictions,
  clientId: string,
  groupId: string | undefined,
  campaignId: string,
): boolean {
  return (
    r.clients.has(clientId) ||
    (groupId !== undefined && r.brands.has(groupId)) ||
    r.campaigns.has(campaignId)
  );
}

/** Set while a staff member who is not a superadmin previews a client (`runPortalOpAs`). */
const previewHides = new AsyncLocalStorage<true>();

export function runHidingRestricted<T>(fn: () => Promise<T>): Promise<T> {
  return previewHides.run(true, fn);
}

/** Who is asking, as far as restrictions care. `appRole` is the Base44 role the proxy asserted. */
export interface RestrictionSubject {
  email: string;
  appRole?: string | null;
}

/**
 * The restrictions this portal caller must not see past, or null when they see everything.
 *
 * Applied to: anyone being previewed by a non-superadmin; a login whose address is a staff row
 * (`users`) that is not a superadmin; and a login the app itself calls an admin with no superadmin
 * row. A client's member — no staff row, app role `user` — is never restricted, and neither is a
 * superadmin's own login.
 */
export async function restrictionsFor(subject: RestrictionSubject): Promise<Restrictions | null> {
  const r = await loadRestrictions();
  if (isUnrestricted(r)) return null;
  if (previewHides.getStore()) return r;
  const [staff] = await db
    .select({ role: schema.users.role })
    .from(schema.users)
    .where(eq(schema.users.email, subject.email.trim().toLowerCase()));
  if (staff) return staff.role === "superadmin" ? null : r;
  return subject.appRole === "admin" ? r : null;
}
