import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { ForbiddenError } from "@/lib/auth/errors";
import { isSuperadmin } from "@/lib/auth/roles";
import { currentSurface } from "@/lib/auth/surface";
import { groupId } from "@/portal/brand-accounts";
import {
  isUnrestricted,
  loadRestrictions,
  restrictedUnder,
  type RestrictionKind,
  type Restrictions,
} from "@/portal/restrictions";
import { audit, currentUser, requireAdmin } from "./auth";
import {
  boardRowGroup,
  resolveBrands,
  type BrandAdminView,
  type CampaignPresentationView,
  type ClientProjectView,
  type PortalUserView,
  type ResolvedBrand,
} from "./portal-admin";

/**
 * Super-admin restrictions, as the DOT Analytics admin console applies them.
 *
 * A super admin can withhold a whole client, one Brand or single campaigns from the console's
 * other admins (`console_restrictions`). For those admins — on the analytics surface only, see
 * `src/lib/auth/surface.ts` — every console read leaves the withheld items out and every write that
 * would touch one is refused, here, on the server: hiding them in the browser would still send them
 * to it. Super admins see and change everything. MetaConsole never passes through this.
 *
 * Withheld is decided per client, as the portal decides it (`restrictedUnder`): a campaign is
 * withheld under a client when that client, the campaign's Brand there, or the campaign is
 * restricted. A campaign on an account two clients share stays visible through the unrestricted one.
 */

export const RESTRICTED_ERROR = "That is restricted. Only a super admin can see or change it.";

/** What the console withholds from one caller, resolved to everything it covers. */
export interface Withheld {
  rules: Restrictions;
  /** Campaigns withheld under EVERY client that covers them (or restricted themselves). */
  campaigns: ReadonlySet<string>;
  /** Ad accounts listed only by restricted clients. */
  accounts: ReadonlySet<string>;
}

/** The Brand (group) each of a client's campaigns counts under there; absent for none. */
const groupsOf = (b: ResolvedBrand): Map<string, string> =>
  new Map(b.view.groups.flatMap((g) => g.campaignIds.map((id) => [id, g.id] as const)));

/** Pure: the explicit restrictions spread over the clients and campaigns they cover. */
export function withheldFrom(rules: Restrictions, clients: readonly ResolvedBrand[]): Withheld {
  const reachable = new Set<string>();
  const covered = new Set<string>();
  const keptAccounts = new Set<string>();
  const lostAccounts = new Set<string>();
  for (const c of clients) {
    const whole = rules.clients.has(c.view.id);
    for (const a of c.view.accountIds) (whole ? lostAccounts : keptAccounts).add(a);
    const groupOf = groupsOf(c);
    for (const id of c.view.campaignIds) {
      covered.add(id);
      if (!restrictedUnder(rules, c.view.id, groupOf.get(id), id)) reachable.add(id);
    }
  }
  const campaigns = new Set(rules.campaigns);
  for (const id of covered) if (!reachable.has(id)) campaigns.add(id);
  return {
    rules,
    campaigns,
    accounts: new Set([...lostAccounts].filter((a) => !keptAccounts.has(a))),
  };
}

let cache: { key: string; at: number; value: Withheld } | null = null;
const CACHE_MS = 10_000;

/** Called after a restriction changes, so the next read cannot serve the old spread. */
const forgetWithheld = () => {
  cache = null;
};

/**
 * What this staff caller must not see, or null when they see everything: a superadmin, a request
 * from anywhere but the analytics console, or nothing restricted at all.
 *
 * The spread over clients costs a full brand resolution, and one console page load makes several
 * reads, so it is kept for a few seconds per set of restrictions. `resolved` is passed by a caller
 * that already holds it.
 */
export async function withheldForCaller(
  resolved?: readonly ResolvedBrand[],
): Promise<Withheld | null> {
  if (currentSurface() !== "analytics") return null;
  const me = await currentUser();
  if (!me || isSuperadmin(me.role)) return null;
  const rules = await loadRestrictions();
  if (isUnrestricted(rules)) return null;
  const key = [rules.clients, rules.brands, rules.campaigns]
    .map((s) => [...s].sort().join(","))
    .join("|");
  if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.value;
  const value = withheldFrom(rules, resolved ?? (await resolveBrands()));
  cache = { key, at: Date.now(), value };
  return value;
}

// ── Reads ──────────────────────────────────────────────────────────────────────────────────────

/** One client without its withheld Brands and campaigns, its counts recounted. */
function trimBrand(rules: Restrictions, b: ResolvedBrand): BrandAdminView {
  const groupOf = groupsOf(b);
  const keep = (id: string) => !restrictedUnder(rules, b.view.id, groupOf.get(id), id);
  const campaignIds = b.view.campaignIds.filter(keep);
  return {
    ...b.view,
    groups: b.view.groups
      .filter((g) => !rules.brands.has(g.id))
      .map((g) => ({
        ...g,
        campaignIds: g.campaignIds.filter(keep),
        projects: g.projects.map((p) => ({ ...p, campaignIds: p.campaignIds.filter(keep) })),
      })),
    campaignIds,
    campaignCount: campaignIds.length,
    visibleCampaignCount: b.shownCampaignIds.filter(keep).length,
  };
}

/** `listBrands` for the caller: every client, less what is withheld from them. */
export async function fetchConsoleBrands(): Promise<BrandAdminView[]> {
  await requireAdmin();
  const resolved = await resolveBrands();
  const withheld = await withheldForCaller(resolved);
  if (!withheld) return resolved.map((r) => r.view);
  return resolved
    .filter((r) => !withheld.rules.clients.has(r.view.id))
    .map((r) => trimBrand(withheld.rules, r));
}

/** Any campaign-keyed list, less the withheld campaigns. */
export async function withoutWithheldCampaigns<T>(
  rows: T[],
  idOf: (row: T) => string,
): Promise<T[]> {
  const withheld = await withheldForCaller();
  return withheld ? rows.filter((r) => !withheld.campaigns.has(idOf(r))) : rows;
}

/** Ad accounts, less those only withheld clients list. */
export async function withoutWithheldAccounts<T extends { id: string }>(rows: T[]): Promise<T[]> {
  const withheld = await withheldForCaller();
  return withheld ? rows.filter((a) => !withheld.accounts.has(a.id)) : rows;
}

export const withoutWithheldPresentation = (rows: CampaignPresentationView[]) =>
  withoutWithheldCampaigns(rows, (r) => r.campaignId);

/** An owner's board rows, less those in a restricted Brand. */
export async function withoutWithheldProjects(
  ownerId: string,
  rows: ClientProjectView[],
): Promise<ClientProjectView[]> {
  const withheld = await withheldForCaller();
  return withheld
    ? rows.filter((p) => !withheld.rules.brands.has(groupId(ownerId, p.groupKey)))
    : rows;
}

/** What a grant (or would-be grant) points at. */
export interface GrantLike {
  scope: string;
  targetId: string;
  parentId?: string | null;
}

const grantWithheld = (w: Withheld, g: GrantLike): boolean =>
  g.scope === "brand"
    ? w.rules.clients.has(g.targetId)
    : g.scope === "group"
      ? w.rules.brands.has(g.targetId) || (!!g.parentId && w.rules.clients.has(g.parentId))
      : w.campaigns.has(g.targetId);

/**
 * Portal logins, each without the grants on withheld items, and how many were left out
 * (`hiddenGrantCount`) — so a login whose access is all restricted reads as restricted, not as one
 * with no access that an admin should "fix".
 */
export async function withoutWithheldGrants(
  users: PortalUserView[],
): Promise<(PortalUserView & { hiddenGrantCount: number })[]> {
  const withheld = await withheldForCaller();
  return users.map((u) => {
    if (!withheld) return { ...u, hiddenGrantCount: 0 };
    const grants = u.grants.filter((g) => !grantWithheld(withheld, g));
    return { ...u, grants, hiddenGrantCount: u.grants.length - grants.length };
  });
}

/**
 * Portal logins less super admins' own, for an admin who is not one: the console keeps super
 * admins out of the other admins' sight (the `app-users` function does the same for sign-in
 * accounts). A super admin, or any caller off the analytics surface, sees every login.
 */
export async function withoutSuperadminLogins<T extends { email: string }>(
  users: T[],
): Promise<T[]> {
  if (currentSurface() !== "analytics") return users;
  const me = await currentUser();
  if (!me || isSuperadmin(me.role)) return users;
  const supers = await db
    .select({ email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.role, "superadmin"));
  const hidden = new Set(supers.map((s) => s.email.trim().toLowerCase()));
  return users.filter((u) => !hidden.has(u.email.trim().toLowerCase()));
}

// ── Writes ─────────────────────────────────────────────────────────────────────────────────────

export type Refusal = { ok: false; error: string };

/**
 * Refuse a console write that would touch a withheld item, before it runs. `targets` names what
 * the write touches, as grants name it; it is only evaluated when something is withheld from the
 * caller, so the lookups some writes need cost nothing otherwise.
 */
export async function refuseIfWithheld(
  targets: () => Promise<GrantLike[]> | GrantLike[],
): Promise<Refusal | null> {
  const withheld = await withheldForCaller();
  if (!withheld) return null;
  return (await targets()).some((t) => grantWithheld(withheld, t))
    ? { ok: false, error: RESTRICTED_ERROR }
    : null;
}

/** A read of something withheld: thrown, since the console never asks for one it was not given. */
export async function assertNotWithheld(targets: GrantLike[]): Promise<void> {
  if (await refuseIfWithheld(() => targets)) throw new ForbiddenError(RESTRICTED_ERROR);
}

/** Every grant a login holds — what pausing or deleting it would take away. */
export async function grantsOfUser(portalUserId: string): Promise<GrantLike[]> {
  return db
    .select({
      scope: schema.portalGrants.scope,
      targetId: schema.portalGrants.targetId,
      parentId: schema.portalGrants.parentId,
    })
    .from(schema.portalGrants)
    .where(eq(schema.portalGrants.portalUserId, portalUserId));
}

/** One grant by id, as a target. */
export async function grantById(id: string): Promise<GrantLike[]> {
  return db
    .select({
      scope: schema.portalGrants.scope,
      targetId: schema.portalGrants.targetId,
      parentId: schema.portalGrants.parentId,
    })
    .from(schema.portalGrants)
    .where(eq(schema.portalGrants.id, id));
}

/** A board-row move touches the Brand the row leaves and the one it joins. */
export async function rowMoveTargets(
  pageId: string,
  groupKey?: string | null,
): Promise<GrantLike[]> {
  const row = await boardRowGroup(pageId);
  if (!row) return [];
  const targets: GrantLike[] = [{ scope: "group", targetId: row.groupId }];
  if (groupKey) targets.push({ scope: "group", targetId: groupId(row.ownerId, groupKey) });
  return targets;
}

// ── Managing restrictions (super admins only) ──────────────────────────────────────────────────

export interface RestrictionsView {
  /** True for a super admin: they may restrict, and the lists below are filled. */
  canRestrict: boolean;
  clients: string[];
  brands: string[];
  campaigns: string[];
}

/**
 * The restrictions, for the console to mark what is restricted. Answered to every admin rather
 * than refused, because `canRestrict` is how the console learns it is talking to a super admin — but
 * an admin gets empty lists: the ids alone would say which clients are being kept from them.
 */
export async function fetchRestrictions(): Promise<RestrictionsView> {
  const me = await requireAdmin();
  if (!isSuperadmin(me.role)) return { canRestrict: false, clients: [], brands: [], campaigns: [] };
  const rules = await loadRestrictions();
  return {
    canRestrict: true,
    clients: [...rules.clients].sort(),
    brands: [...rules.brands].sort(),
    campaigns: [...rules.campaigns].sort(),
  };
}

/** Restrict one client, Brand or campaign to super admins, or lift that. Super admins only. */
export async function updateRestriction(input: {
  kind: RestrictionKind;
  targetId: string;
  restricted: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  const me = await requireAdmin();
  if (!isSuperadmin(me.role)) return { ok: false, error: "Only a super admin can restrict." };
  const T = schema.consoleRestrictions;
  if (input.restricted) {
    const error = await unknownTarget(input.kind, input.targetId);
    if (error) return { ok: false, error };
    await db
      .insert(T)
      .values({ kind: input.kind, targetId: input.targetId, createdBy: me.email })
      .onConflictDoNothing();
  } else {
    await db.delete(T).where(and(eq(T.kind, input.kind), eq(T.targetId, input.targetId)));
  }
  forgetWithheld();
  await audit(
    input.restricted ? "console.restrict" : "console.unrestrict",
    `${input.kind} ${input.targetId}`,
  );
  return { ok: true };
}

/**
 * Why a restriction could not match anything, or null. A restriction on a mistyped id would sit in
 * the table looking like protection while protecting nothing.
 */
async function unknownTarget(kind: RestrictionKind, targetId: string): Promise<string | null> {
  if (kind === "client") {
    const [row] = await db
      .select({ id: schema.brands.id })
      .from(schema.brands)
      .where(eq(schema.brands.id, targetId));
    return row ? null : "Client not found";
  }
  if (kind === "campaign") {
    const [row] = await db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, targetId));
    return row ? null : "Campaign not found";
  }
  // A Brand is a group of an owner's board rows with no row of its own; its id is `<owner>:<key>`.
  return /^[^:]+:.+$/.test(targetId) ? null : "That is not a brand id";
}
