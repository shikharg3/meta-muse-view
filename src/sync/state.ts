import { and, eq, isNotNull, desc, lt, sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import type { InsightsClient, MetaApiEvent } from "@/meta/types";

type Phase = "structure" | "insights";

/** True until the account completes its first insights sync (drives the initial backfill). */
export async function isFirstInsightsSync(accountId: string): Promise<boolean> {
  const [row] = await db
    .select({ last: schema.syncState.lastInsightsSync })
    .from(schema.syncState)
    .where(eq(schema.syncState.accountId, accountId));
  return !row?.last;
}

/**
 * Account ids that have completed at least one structure sync. Used to push never-synced
 * accounts (e.g. newly added ones) to the front of the cycle so they get baseline data
 * immediately instead of waiting behind every existing account's refresh.
 */
export async function getStructuredAccountIds(): Promise<Set<string>> {
  const rows = await db
    .select({ id: schema.syncState.accountId })
    .from(schema.syncState)
    .where(isNotNull(schema.syncState.lastStructureSync));
  return new Set(rows.map((r) => r.id));
}

/**
 * CSV-imported accounts (src/server/fns/meta-import.ts): those with at least one upload in
 * `import_batches`. Their `accounts.source` stays 'meta' like every other account; the upload is
 * the marker. The token cannot read them, so nothing may call Meta for them, and a CSV carries no
 * account status or cap, so nothing that infers live delivery state may read them. Their spend
 * counts everywhere.
 */
export async function getImportedAccountIds(): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ id: schema.importBatches.accountId })
    .from(schema.importBatches);
  return new Set(rows.map((r) => r.id));
}

export async function markSync(
  accountId: string,
  phase: Phase,
  error: string | null,
): Promise<void> {
  const ok = error === null;
  const stamp = new Date();
  const advanceStructure = ok && phase === "structure";
  const advanceInsights = ok && phase === "insights";
  const insertVals = {
    accountId,
    status: ok ? "ok" : "error",
    lastError: error,
    lastStructureSync: advanceStructure ? stamp : null,
    lastInsightsSync: advanceInsights ? stamp : null,
  };
  await db
    .insert(schema.syncState)
    .values(insertVals)
    .onConflictDoUpdate({
      target: schema.syncState.accountId,
      set: {
        status: insertVals.status,
        lastError: insertVals.lastError,
        ...(advanceStructure ? { lastStructureSync: stamp } : {}),
        ...(advanceInsights ? { lastInsightsSync: stamp } : {}),
      },
    });
}

/** Record one connection's `debug_token` verdict; returns whether its token is usable. */
export async function recordTokenHealth(
  connectionId: string,
  client: InsightsClient,
): Promise<boolean> {
  let isValid = false;
  let scopes: string[] = [];
  let note: string | null = null;
  try {
    const d = await client.debugToken();
    isValid = d.is_valid;
    scopes = d.scopes;
  } catch (e) {
    note = e instanceof Error ? e.message : String(e);
  }
  await db
    .update(schema.metaConnections)
    .set({ checkedAt: new Date(), isValid, scopes, note })
    .where(eq(schema.metaConnections.id, connectionId));
  return isValid;
}

/** Persist the access tier observed on a connection's live BUC headers, so its next cycle can size
 *  its pacing. A null observation (no header seen) keeps the last known tier. */
export async function recordObservedTier(connectionId: string, tier: string | null): Promise<void> {
  if (!tier) return;
  await db
    .update(schema.metaConnections)
    .set({ tier })
    .where(eq(schema.metaConnections.id, connectionId));
}

/** Stamp the end of a refresh pass over a connection's accounts: `error` null = it finished. */
export async function recordConnectionSync(
  connectionId: string,
  error: string | null,
): Promise<void> {
  await db
    .update(schema.metaConnections)
    .set({ syncedAt: new Date(), syncError: error })
    .where(eq(schema.metaConnections.id, connectionId));
}

export interface ServiceHealth {
  ok: boolean;
  checkedAt: string | null;
  note: string | null;
}

/** Upsert a background service's sync health (e.g. "notion") so a silent failure surfaces in the UI. */
export async function recordServiceHealth(
  service: string,
  ok: boolean,
  note: string | null,
): Promise<void> {
  const vals = { service, ok, checkedAt: new Date(), note };
  await db
    .insert(schema.serviceHealth)
    .values(vals)
    .onConflictDoUpdate({ target: schema.serviceHealth.service, set: vals });
}

/** Read a service's last recorded health, or null when it has never run. */
export async function getServiceHealth(service: string): Promise<ServiceHealth | null> {
  const [row] = await db
    .select()
    .from(schema.serviceHealth)
    .where(eq(schema.serviceHealth.service, service));
  if (!row) return null;
  return {
    ok: row.ok,
    checkedAt: row.checkedAt ? row.checkedAt.toISOString() : null,
    note: row.note ?? null,
  };
}

/**
 * Milliseconds since a service last recorded anything, or null when it never has.
 *
 * The point is that this clock lives in Postgres, so it survives a process restart. An in-memory
 * timestamp cannot space out work across deployments — which is exactly the gap that let a run of
 * restarts fire one Meta sweep each.
 */
export async function msSinceLastCycle(service: string): Promise<number | null> {
  const [row] = await db
    .select({ checkedAt: schema.serviceHealth.checkedAt })
    .from(schema.serviceHealth)
    .where(eq(schema.serviceHealth.service, service));
  if (!row?.checkedAt) return null;
  return Date.now() - row.checkedAt.getTime();
}

/**
 * A manual sync waiting for the worker: "Sync now" asks for `core`, a reset for `full`.
 *
 * Only `meta-sync` runs cycles. The web servers (meta-web, and meta-web-next behind the Base44 app)
 * used to run one in-process when an admin clicked, with whatever sync code THEIR build carried —
 * on 2026-12-14 a stale meta-web-next build wrote VND spend over the USD rows. A request is a row
 * under this `service_health` key instead, the same table that already carries the worker's
 * cross-process cycle clock, and the worker claims it between its own passes.
 */
const SYNC_REQUEST_SERVICE = "sync-request";

export type SyncRequest = "core" | "full";

/**
 * Ask the worker for a sync. Requests coalesce into one row: a `full` asked for while a `core` waits
 * (or the other way round) leaves a `full`, which covers both; the earliest ask time is kept.
 */
export async function requestSync(kind: SyncRequest): Promise<void> {
  const t = schema.serviceHealth;
  await db
    .insert(t)
    .values({ service: SYNC_REQUEST_SERVICE, ok: true, checkedAt: new Date(), note: kind })
    .onConflictDoUpdate({
      target: t.service,
      set: {
        note: sql`CASE WHEN ${t.note} = 'full' OR excluded.note = 'full' THEN 'full' ELSE 'core' END`,
        checkedAt: sql`least(${t.checkedAt}, excluded.checked_at)`,
      },
    });
}

/** True while a request waits for the worker to claim it. */
export async function hasSyncRequest(): Promise<boolean> {
  const [row] = await db
    .select({ service: schema.serviceHealth.service })
    .from(schema.serviceHealth)
    .where(eq(schema.serviceHealth.service, SYNC_REQUEST_SERVICE));
  return Boolean(row);
}

/** Claim the waiting request, or null when there is none. One statement, so a request is never
 *  claimed twice and one written meanwhile is never lost. */
export async function takeSyncRequest(): Promise<SyncRequest | null> {
  const [row] = await db
    .delete(schema.serviceHealth)
    .where(eq(schema.serviceHealth.service, SYNC_REQUEST_SERVICE))
    .returning({ note: schema.serviceHealth.note });
  if (!row) return null;
  return row.note === "full" ? "full" : "core";
}

export interface Checkpoint {
  backfilledThrough: string | null;
  cursor: string | null;
}

/** Read a dataset's backfill checkpoint for an account (null = never started). */
export async function getCheckpoint(
  accountId: string,
  dataset: string,
): Promise<Checkpoint | null> {
  const [row] = await db
    .select({
      backfilledThrough: schema.syncCheckpoints.backfilledThrough,
      cursor: schema.syncCheckpoints.cursor,
    })
    .from(schema.syncCheckpoints)
    .where(
      and(
        eq(schema.syncCheckpoints.accountId, accountId),
        eq(schema.syncCheckpoints.dataset, dataset),
      ),
    );
  return row ? { backfilledThrough: row.backfilledThrough, cursor: row.cursor } : null;
}

/** Upsert a dataset's backfill checkpoint; only the provided fields change. */
export async function setCheckpoint(
  accountId: string,
  dataset: string,
  patch: Partial<Checkpoint>,
): Promise<void> {
  await db
    .insert(schema.syncCheckpoints)
    .values({
      accountId,
      dataset,
      backfilledThrough: patch.backfilledThrough ?? null,
      cursor: patch.cursor ?? null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [schema.syncCheckpoints.accountId, schema.syncCheckpoints.dataset],
      set: {
        ...(patch.backfilledThrough !== undefined
          ? { backfilledThrough: patch.backfilledThrough }
          : {}),
        ...(patch.cursor !== undefined ? { cursor: patch.cursor } : {}),
        updatedAt: new Date(),
      },
    });
}

/** Fields Meta has rejected for a request key — loaded once into the client's in-memory cache. */
export async function getFieldBlocklist(memoKey: string): Promise<string[]> {
  const [row] = await db
    .select({ fields: schema.metaFieldBlocklist.fields })
    .from(schema.metaFieldBlocklist)
    .where(eq(schema.metaFieldBlocklist.memoKey, memoKey));
  return Array.isArray(row?.fields) ? (row.fields as string[]) : [];
}

/** Persist the full set of rejected fields for a request key (the caller maintains the union). */
export async function saveFieldBlocklist(memoKey: string, fields: string[]): Promise<void> {
  await db
    .insert(schema.metaFieldBlocklist)
    .values({ memoKey, fields, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: schema.metaFieldBlocklist.memoKey,
      set: { fields, updatedAt: new Date() },
    });
}

/** Persist a notable API event (rate-limit throttle or hard failure) for admin visibility. */
export async function recordSyncEvent(e: MetaApiEvent): Promise<void> {
  await db.insert(schema.syncEvents).values({
    id: crypto.randomUUID(),
    at: new Date(e.at),
    kind: e.kind,
    code: e.code,
    accountId: e.accountId || null,
    message: e.message.slice(0, 500),
    retryAfterMin: e.retryAfterMin,
    pressure: e.pressure,
  });
}

/** Most recent API events, newest first. */
export function getRecentSyncEvents(limit = 50) {
  return db.select().from(schema.syncEvents).orderBy(desc(schema.syncEvents.at)).limit(limit);
}

/** Drop API events older than `days` so the log stays bounded. */
export async function pruneSyncEvents(days = 7): Promise<void> {
  const cutoff = new Date(Date.now() - days * 86_400_000);
  await db.delete(schema.syncEvents).where(lt(schema.syncEvents.at, cutoff));
}
