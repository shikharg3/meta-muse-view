import { sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { runCycle, isCycleRunning } from "@/sync/cycle";
import { requireAdmin, audit } from "./auth";

/**
 * Wipe every synced artifact (structure, insights, sync state, each connection's token health)
 * while keeping the connections themselves. sync_state removal makes the next cycle treat every
 * account as a first run, i.e. a full backfill; the cleared tier puts every app back on
 * conservative pacing until the cycle re-observes it.
 */
export async function wipeSyncedData(): Promise<void> {
  await db.execute(sql`
    truncate table
      accounts, campaigns, ad_sets, ads, ad_creatives,
      insights_daily, insights_breakdown_daily,
      sync_state
  `);
  await db.update(schema.metaConnections).set({
    checkedAt: null,
    isValid: null,
    scopes: null,
    note: null,
    tier: null,
    syncedAt: null,
    syncError: null,
  });
}

export interface ResetResult {
  ok: true;
  /** False when a cycle was already in flight in this process (wipe still happened). */
  syncStarted: boolean;
}

/** Wipe all synced data, then kick off a full resync in the background. */
export async function resetAndResync(): Promise<ResetResult> {
  await requireAdmin();
  await audit("sync.reset", "wiped all synced data and triggered a full resync");
  await wipeSyncedData();
  if (isCycleRunning()) return { ok: true, syncStarted: false };
  // `force`: a human clicked this. The restart cooldown exists to stop repeated AUTOMATIC sweeps,
  // not to override a deliberate instruction.
  void runCycle({ full: true, force: true }).catch((e) =>
    console.error("[reset] background resync failed:", e),
  );
  return { ok: true, syncStarted: true };
}

/** Kick a fresh CORE refresh (headline metrics, active accounts — fast) in the background; no wipe.
 *  The daily full pass still covers all metrics + breakdowns. Admin-only. */
export async function triggerSync(): Promise<{ ok: true; started: boolean }> {
  await requireAdmin();
  if (isCycleRunning()) return { ok: true, started: false };
  await audit("sync.manual", "triggered a manual core refresh");
  void runCycle({ full: false, force: true }).catch((e) =>
    console.error("[sync] manual core refresh failed:", e),
  );
  return { ok: true, started: true };
}
