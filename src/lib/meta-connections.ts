import { asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { env } from "@/lib/env";
import { encryptSecret, decryptSecret } from "@/lib/crypto";
import { normalizeTier, type AccessTier } from "@/meta/rate-limit";

/**
 * Meta connections: one Business Manager's system-user token, minted against that BM's own app. See
 * `schema.metaConnections` for why there is one per BM rather than one shared hub token.
 *
 * This module owns storage, validation and the read views. Authorisation lives in
 * `src/server/fns/meta-connections.ts`; the sync's health writes live in `src/sync/state.ts`.
 */

/** A connection as the sync uses it: secrets decrypted. Server-only — never returned by an op. */
export interface MetaConnection {
  id: string;
  label: string;
  bmId: string;
  appId: string;
  appSecret: string;
  token: string;
  apiVersion: string;
  accountIds: string[];
  enabled: boolean;
  /** Last `debug_token` verdict; null = never checked. */
  isValid: boolean | null;
  /** Last raw `ads_api_access_tier` seen on this app; sizes its pacing. */
  tier: string | null;
  syncError: string | null;
}

export const DEFAULT_API_VERSION = "v25.0";

/** Oldest first: the first connection is the tiebreak when several tokens see one account. */
export async function listConnections(
  opts: { enabledOnly?: boolean } = {},
): Promise<MetaConnection[]> {
  const rows = await db
    .select()
    .from(schema.metaConnections)
    .where(opts.enabledOnly ? eq(schema.metaConnections.enabled, true) : undefined)
    .orderBy(asc(schema.metaConnections.createdAt), asc(schema.metaConnections.id));
  const key = env().APP_ENCRYPTION_KEY;
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    bmId: row.bmId,
    appId: row.appId,
    appSecret: decryptSecret(row.appSecretEnc, key),
    token: decryptSecret(row.tokenEnc, key),
    apiVersion: row.apiVersion,
    accountIds: row.accountIds,
    enabled: row.enabled,
    isValid: row.isValid,
    tier: row.tier,
    syncError: row.syncError,
  }));
}

export async function getConnection(id: string): Promise<MetaConnection | null> {
  return (await listConnections()).find((c) => c.id === id) ?? null;
}

export interface ConnectionInput {
  /** Absent = create. */
  id?: string;
  label: string;
  bmId: string;
  appId: string;
  /** Write-only: blank on an update keeps the stored value; required on create. */
  appSecret?: string;
  token?: string;
  apiVersion?: string;
  /** Comma/whitespace separated; bare numbers gain their `act_` prefix. */
  accountIds: string;
  enabled: boolean;
}

export type SaveResult = { ok: true; id: string } | { ok: false; error: string };

const NUMERIC = /^\d+$/;

/** `"act_1, 2  act_3"` → `["act_1","act_2","act_3"]`, or the first token that is not an account id. */
export function parseAccountIds(raw: string): { ids: string[] } | { bad: string } {
  const ids: string[] = [];
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    const id = NUMERIC.test(part) ? `act_${part}` : part;
    if (!/^act_\d+$/.test(id)) return { bad: part };
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids };
}

/**
 * Create or update a connection. Domain refusals are returned, not thrown, so the settings screens
 * can show them: both frontends read `{ok:false,error}` as the refusal channel.
 */
export async function saveConnection(input: ConnectionInput): Promise<SaveResult> {
  const label = input.label.trim();
  const bmId = input.bmId.trim();
  const appId = input.appId.trim();
  const appSecret = input.appSecret?.trim() ?? "";
  const token = input.token?.trim() ?? "";
  const apiVersion = input.apiVersion?.trim() || DEFAULT_API_VERSION;
  if (!label) return { ok: false, error: "Give the connection a name." };
  if (!NUMERIC.test(bmId)) return { ok: false, error: "Business Manager ID must be numeric." };
  if (!NUMERIC.test(appId)) return { ok: false, error: "App ID must be numeric." };
  if (!/^v\d+\.\d+$/.test(apiVersion))
    return { ok: false, error: `API version must look like ${DEFAULT_API_VERSION}.` };
  const parsed = parseAccountIds(input.accountIds);
  if ("bad" in parsed) return { ok: false, error: `"${parsed.bad}" is not an ad account id.` };

  const existing = input.id
    ? ((
        await db
          .select()
          .from(schema.metaConnections)
          .where(eq(schema.metaConnections.id, input.id))
      )[0] ?? null)
    : null;
  if (input.id && !existing) return { ok: false, error: "That connection no longer exists." };
  if (!existing && (!appSecret || !token))
    return { ok: false, error: "A new connection needs its app secret and system-user token." };

  // Named refusals for the two isolation rules, rather than a bare unique-violation from Postgres.
  const others = await db
    .select({
      id: schema.metaConnections.id,
      label: schema.metaConnections.label,
      bmId: schema.metaConnections.bmId,
      appId: schema.metaConnections.appId,
    })
    .from(schema.metaConnections);
  for (const other of others) {
    if (other.id === existing?.id) continue;
    if (other.bmId === bmId)
      return { ok: false, error: `Business Manager ${bmId} is already "${other.label}".` };
    if (other.appId === appId)
      return {
        ok: false,
        error: `App ${appId} already belongs to "${other.label}" — each Business Manager needs its own Meta app.`,
      };
  }

  const key = env().APP_ENCRYPTION_KEY;
  const now = new Date();
  const fields = {
    label,
    bmId,
    appId,
    apiVersion,
    accountIds: parsed.ids,
    enabled: input.enabled,
    updatedAt: now,
    ...(appSecret ? { appSecretEnc: encryptSecret(appSecret, key) } : {}),
    ...(token ? { tokenEnc: encryptSecret(token, key) } : {}),
  };
  if (!existing) {
    const id = crypto.randomUUID();
    await db.insert(schema.metaConnections).values({
      id,
      ...fields,
      appSecretEnc: encryptSecret(appSecret, key),
      tokenEnc: encryptSecret(token, key),
      createdAt: now,
    });
    return { ok: true, id };
  }
  // A new token or a different app invalidates what was observed about the old one: the verdict
  // belongs to the token, the access tier to the app. Clearing the tier puts the next cycle on
  // conservative pacing until it re-observes the real one — a swap to a dev-tier app must not be
  // paced as standard.
  const reset =
    token || appId !== existing.appId
      ? { checkedAt: null, isValid: null, scopes: null, note: null, tier: null, syncError: null }
      : {};
  await db
    .update(schema.metaConnections)
    .set({ ...fields, ...reset })
    .where(eq(schema.metaConnections.id, existing.id));
  return { ok: true, id: existing.id };
}

/**
 * Remove a connection. Its accounts and their history stay — this database is the record of every
 * account ever synced — and simply stop refreshing until another connection's token sees them.
 */
export async function deleteConnection(
  id: string,
): Promise<{ ok: true; label: string } | { ok: false; error: string }> {
  return db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(schema.metaConnections)
      .where(eq(schema.metaConnections.id, id))
      .returning({ label: schema.metaConnections.label });
    if (!gone) return { ok: false as const, error: "That connection no longer exists." };
    await tx
      .update(schema.accounts)
      .set({ connectionId: null })
      .where(eq(schema.accounts.connectionId, id));
    return { ok: true as const, label: gone.label };
  });
}

/** What any approved user may see about a connection: identity and health, no app or secret. */
export interface ConnectionHealth {
  id: string;
  label: string;
  bmId: string;
  enabled: boolean;
  /** null = never checked, which is not the same as valid. */
  tokenValid: boolean | null;
  checkedAt: string | null;
  scopes: string[];
  tier: AccessTier | null;
  /** Meta's reason when the last token check failed. */
  note: string | null;
  /** When the last refresh pass over this connection's accounts ended. */
  lastSyncAt: string | null;
  /** Why that pass stopped early; null when it finished. */
  syncError: string | null;
  /** Ad accounts this connection's token currently reads. */
  accounts: number;
}

/** The admin settings view: health plus the non-secret configuration. */
export interface MetaConnectionView extends ConnectionHealth {
  appId: string;
  apiVersion: string;
  accountIds: string[];
  createdAt: string;
}

export async function connectionViews(): Promise<MetaConnectionView[]> {
  const [rows, counts] = await Promise.all([
    db
      .select()
      .from(schema.metaConnections)
      .orderBy(asc(schema.metaConnections.createdAt), asc(schema.metaConnections.id)),
    db
      .select({ id: schema.accounts.connectionId, n: sql<number>`count(*)::int` })
      .from(schema.accounts)
      .where(isNotNull(schema.accounts.connectionId))
      .groupBy(schema.accounts.connectionId),
  ]);
  const byId = new Map(counts.map((c) => [c.id, Number(c.n)]));
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    bmId: row.bmId,
    enabled: row.enabled,
    // A row never checked reads as unknown even if a stale `is_valid` survived a migration.
    tokenValid: row.checkedAt ? row.isValid : null,
    checkedAt: row.checkedAt?.toISOString() ?? null,
    scopes: row.scopes ?? [],
    tier: normalizeTier(row.tier),
    note: row.note,
    lastSyncAt: row.syncedAt?.toISOString() ?? null,
    syncError: row.syncError,
    accounts: byId.get(row.id) ?? 0,
    appId: row.appId,
    apiVersion: row.apiVersion,
    accountIds: row.accountIds,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function connectionHealth(): Promise<ConnectionHealth[]> {
  return (await connectionViews()).map(
    ({ appId: _a, apiVersion: _v, accountIds: _ids, createdAt: _c, ...health }) => health,
  );
}

/** Health of the connection syncing one Business Manager, or null when none does. */
export async function connectionHealthForBm(bmId: string): Promise<ConnectionHealth | null> {
  return (await connectionHealth()).find((c) => c.bmId === bmId) ?? null;
}

/** One account as one connection's token sees it. */
export interface Sighting {
  connectionId: string;
  bmId: string;
  accounts: { id: string; businessId: string | null }[];
}

/**
 * Decide which connection reads each account, given what every token saw this cycle.
 *
 * An account seen by several tokens (shared to more than one BM) is read by exactly one, chosen by:
 *   1. the connection for the BM that OWNS the account (`accounts.business.id`), when Meta exposes it;
 *   2. else the account's current connection, if it still sees it — no flapping between cycles;
 *   3. else the first connection that sees it, in `sightings` order (oldest connection first).
 *
 * An account no token saw keeps its current connection: a BM whose token died must not orphan its
 * accounts, and they rejoin the moment the token is fixed. Returns only the assignments that changed.
 */
export function resolveOwners(
  sightings: Sighting[],
  current: Map<string, string | null>,
): Map<string, string> {
  const candidates = new Map<string, { businessId: string | null; by: Sighting[] }>();
  for (const s of sightings)
    for (const a of s.accounts) {
      const entry = candidates.get(a.id) ?? { businessId: null, by: [] };
      entry.businessId ??= a.businessId;
      if (!entry.by.includes(s)) entry.by.push(s);
      candidates.set(a.id, entry);
    }
  const changed = new Map<string, string>();
  for (const [accountId, { businessId, by }] of candidates) {
    const was = current.get(accountId) ?? null;
    const owner =
      by.find((s) => businessId !== null && s.bmId === businessId) ??
      by.find((s) => s.connectionId === was) ??
      by[0];
    if (owner.connectionId !== was) changed.set(accountId, owner.connectionId);
  }
  return changed;
}

/** Persist `resolveOwners` output, one UPDATE per receiving connection. */
export async function assignOwners(changed: Map<string, string>): Promise<void> {
  const byConnection = new Map<string, string[]>();
  for (const [accountId, connectionId] of changed)
    byConnection.set(connectionId, [...(byConnection.get(connectionId) ?? []), accountId]);
  for (const [connectionId, ids] of byConnection)
    await db.update(schema.accounts).set({ connectionId }).where(inArray(schema.accounts.id, ids));
}
