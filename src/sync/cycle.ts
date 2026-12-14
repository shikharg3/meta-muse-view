import { MetaClient, MetaAuthError, MetaCircuitOpenError } from "@/meta/client";
import type { InsightsClient } from "@/meta/types";
import { db, schema } from "@/db/client";
import { and, eq, notInArray } from "drizzle-orm";
import { Limiter } from "@/meta/limiter";
import { pacingFor, normalizeTier } from "@/meta/rate-limit";
import {
  listConnections,
  resolveOwners,
  assignOwners,
  type MetaConnection,
} from "@/lib/meta-connections";
import { syncStructure, syncAccounts } from "./jobs/structure";
import { syncInsights, syncInsightsRange } from "./jobs/insights";
import { syncBreakdowns } from "./jobs/breakdowns";
import { BREAKDOWN_GROUPS, CORE_METRICS } from "@/meta/fieldsets";
import { accountStatus } from "@/server/agg";
import { addDays } from "@/lib/range";
import { syncClients } from "./jobs/clients";
import { syncNotionDailyBudgets } from "./jobs/notion-budget";
import { syncEdges, syncActivities, syncLeadForms } from "./jobs/objects";
import { purgeExcluded } from "./exclusions";
import { convertLegacyFx } from "./fx-legacy";
import {
  markSync,
  recordTokenHealth,
  getFieldBlocklist,
  saveFieldBlocklist,
  getCheckpoint,
  setCheckpoint,
  getStructuredAccountIds,
  recordSyncEvent,
  pruneSyncEvents,
  recordObservedTier,
  recordConnectionSync,
  recordServiceHealth,
  getServiceHealth,
  hasSyncRequest,
  msSinceLastCycle,
} from "./state";
import { runOnce, type Jobs } from "./run";
import { syncCreativeImages, syncCreativeSpecs } from "./jobs/creative-specs";
import { triggerCreativeMirror } from "./jobs/creative-mirror";
import { env } from "@/lib/env";
import { MAX_CYCLE_MIN } from "@/lib/health-lines";
import {
  detectSpendDropAlerts,
  detectAccountAlerts,
  detectUnassignedSpendAlerts,
  sendAlertChannelMessage,
} from "./alerts";

// First sync of an account backfills as much history as Meta retains; later cycles
// only refresh the trailing edge. Meta caps plain insights at 37 months but
// breakdown queries at 13 months, so the two backfills use different ceilings.
export const BACKFILL_DAYS = 1125; // ~37 months: Meta's max insights retention
export const BREAKDOWN_BACKFILL_DAYS = 394; // 13 months: Meta's breakdown retention cap
export const INSIGHTS_REFRESH_DAYS = 28; // trailing refresh >= the 28-day attribution window
export const BREAKDOWN_REFRESH_DAYS = 28;

const BACKFILL_CHUNK = 90;
const LEVELS = ["account", "campaign", "adset", "ad"] as const;
const STANDARD_BREAKDOWN_GROUPS = BREAKDOWN_GROUPS.filter((g) => !g[0].endsWith("_asset"));
const ASSET_BREAKDOWN_GROUPS = BREAKDOWN_GROUPS.filter((g) => g[0].endsWith("_asset"));

/**
 * Order accounts so never-structured ones (e.g. just added to the system user) come first,
 * preserving enumeration order within each group. The cycle is sequential and rate-limited, so a
 * new account placed at the back of the queue can be starved for a full cycle; front-loading it
 * guarantees it gets baseline structure + insights right away.
 */
export function orderUnsyncedFirst(ids: string[], structured: Set<string>): string[] {
  const fresh = ids.filter((id) => !structured.has(id));
  const rest = ids.filter((id) => structured.has(id));
  return [...fresh, ...rest];
}

/**
 * Accounts to refresh this cycle. On the hourly CORE pass, already-synced DISABLED accounts are
 * skipped — a disabled account produces no new data, its history is finished by the backfill, and
 * the enumeration keeps its status current so it rejoins instantly if re-enabled. The daily FULL
 * pass still refreshes everything (catches post-disablement attribution settling).
 */
export function refreshAccountIds(
  ordered: string[],
  disabled: Set<string>,
  structured: Set<string>,
  full: boolean,
): string[] {
  if (full) return ordered;
  return ordered.filter((id) => !(disabled.has(id) && structured.has(id)));
}

/**
 * Advance one dataset's historical backfill by a single chunk, resuming from a persisted
 * checkpoint. Bounding each cycle to one chunk per dataset means every account is touched every
 * cycle (rate-limited early accounts don't starve later ones) and history fills in resumably.
 */
export async function backfillStep(
  accountId: string,
  dataset: string,
  maxDays: number,
  today: Date,
  run: (since: string, until: string) => Promise<unknown>,
  floorDate?: string, // account creation date; backfill never walks older than this
): Promise<boolean> {
  const todayYmd = today.toISOString().slice(0, 10);
  // Don't backfill older than the account existed: clamp the retention floor to the account's
  // creation date so a brand-new account finishes in ~1 chunk instead of walking empty months.
  const retentionFloor = addDays(todayYmd, -(maxDays - 1));
  const floor = floorDate && floorDate > retentionFloor ? floorDate : retentionFloor;
  const cp = await getCheckpoint(accountId, dataset);
  const doneThrough = cp?.backfilledThrough ?? todayYmd;
  if (doneThrough <= floor) return false; // fully backfilled
  const until = addDays(doneThrough, -1);
  const cand = addDays(until, -(BACKFILL_CHUNK - 1));
  const since = cand < floor ? floor : cand;
  await run(since, until);
  await setCheckpoint(accountId, dataset, { backfilledThrough: since });
  return true;
}
/** Build a MetaClient for one connection with the given limiter (refresh and backfill differ). The
 *  limiter is the connection's own: each BM has its own app, so its own rate-limit budget. */
function buildClient(conn: MetaConnection, limiter: Limiter): MetaClient {
  return new MetaClient(
    {
      appId: conn.appId,
      appSecret: conn.appSecret,
      token: conn.token,
      version: conn.apiVersion,
    },
    {
      limiter,
      // Persist discovered bad-field sets so the costly bisection discovery runs once per restart.
      fieldStore: { load: getFieldBlocklist, save: saveFieldBlocklist },
      // Persist rate-limit/throttle events so admins can see when (and why) the API pushes back.
      onEvent: (e) => void recordSyncEvent(e).catch(() => {}),
    },
  );
}

/** Why a connection's token check failed, as recorded on the connection and sent to Telegram. */
const TOKEN_DEAD = "Meta token invalid/expired or app blocked";

/** A connection whose token checked out, with the accounts it can see this cycle. */
interface OpenConnection {
  conn: MetaConnection;
  client: MetaClient;
  seen: { id: string; businessId: string | null }[];
}

/**
 * Check one connection's token and enumerate its accounts. Returns the failure reason instead when
 * the token is dead: a hollow pass that writes no data yet reports success is what masked a ~13-day
 * outage, so a dead token stops ITS connection loudly — and only its connection.
 */
async function openConnection(
  conn: MetaConnection,
): Promise<OpenConnection | { conn: MetaConnection; error: string }> {
  // Size pacing from this app's last observed access tier. Unknown/dev → conservative.
  const pacing = pacingFor(normalizeTier(conn.tier));
  const client = buildClient(
    conn,
    new Limiter(pacing.refresh.concurrency, pacing.refresh.intervalMs),
  );
  // Recorded before enumeration, so a deleted/expired app is captured even when enumeration throws.
  if (!(await recordTokenHealth(conn.id, client))) {
    console.error(`[sync] ${conn.label}: ${TOKEN_DEAD} — skipping its accounts this cycle`);
    return { conn, error: TOKEN_DEAD };
  }
  // Enumeration can hit a transient rate limit (#80004); fall back to the accounts this connection
  // already reads, so a throttled getAccounts doesn't stall the whole BM.
  let seen: OpenConnection["seen"];
  try {
    seen = await syncAccounts(client);
  } catch (e) {
    console.error(
      `[sync] ${conn.label}: account enumeration failed; using its known accounts:`,
      e instanceof Error ? e.message : e,
    );
    // Never a CSV-imported account (one with an upload in import_batches): no token CAN read it,
    // and calling Meta for it returns #100/33, whose field bisection would poison the shared
    // meta_field_blocklist for every account.
    seen = await db
      .select({ id: schema.accounts.id, businessId: schema.accounts.businessId })
      .from(schema.accounts)
      .where(
        and(
          eq(schema.accounts.connectionId, conn.id),
          notInArray(
            schema.accounts.id,
            db.select({ id: schema.importBatches.accountId }).from(schema.importBatches),
          ),
        ),
      );
  }
  if (conn.accountIds.length) seen = seen.filter((a) => conn.accountIds.includes(a.id));
  return { conn, client, seen };
}

/**
 * Tell the alert channel when a connection starts or stops failing. Transitions only: a BM that stays
 * down must not post every hour, and one that recovers must say so, or the last word is a stale alarm.
 */
async function notifyConnectionChanges(
  connections: MetaConnection[],
  failures: Map<string, string>,
  ownedCount: Map<string, number>,
): Promise<void> {
  const lines: string[] = [];
  for (const conn of connections) {
    const wasFailing = conn.isValid === false || conn.syncError !== null;
    const reason = failures.get(conn.id);
    if (reason !== undefined && !wasFailing)
      lines.push(
        `⚠️ Meta connection "${conn.label}" (BM ${conn.bmId}) stopped syncing: ${reason}. ` +
          `${ownedCount.get(conn.id) ?? 0} ad account(s) are not refreshing until it is fixed in Settings.`,
      );
    else if (reason === undefined && wasFailing)
      lines.push(`✅ Meta connection "${conn.label}" (BM ${conn.bmId}) is syncing again.`);
  }
  if (!lines.length) return;
  const r = await sendAlertChannelMessage(lines.join("\n"));
  if (!r.ok) console.error("[sync] connection alert not delivered:", r.error);
}

/**
 * Refresh jobs (no historical backfill — that's runBackfillCycle). `full=false` (hourly) pulls only
 * the CORE KPI metrics and skips breakdowns, so it finishes fast; `full=true` (daily, and manual
 * Sync-now / reset) pulls every metric group + breakdowns. Either way the dashboard KPIs stay fresh.
 */
export function buildRefreshJobs(full: boolean): Jobs {
  return {
    structure: async (client, id) => {
      try {
        await syncStructure(client, id);
        await markSync(id, "structure", null);
      } catch (e) {
        await markSync(id, "structure", e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    insights: async (client, id) => {
      // CORE metrics every hour (fast); the full 219-metric set only on the daily `full` pass.
      const groups = full ? undefined : [CORE_METRICS];
      try {
        for (const level of LEVELS) {
          await syncInsights(client, id, { level, days: INSIGHTS_REFRESH_DAYS, groups });
        }
        await markSync(id, "insights", null);
      } catch (e) {
        await markSync(id, "insights", e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    breakdowns: async (client, id) => {
      if (!full) return; // breakdowns refresh on the daily full pass only (they power Audiences)
      try {
        for (const level of ["account", "campaign"] as const) {
          await syncBreakdowns(client, id, {
            groups: STANDARD_BREAKDOWN_GROUPS,
            days: BREAKDOWN_REFRESH_DAYS,
            level,
          });
        }
        // Asset breakdowns are ad-level only + very high cardinality → refresh window only.
        await syncBreakdowns(client, id, {
          groups: ASSET_BREAKDOWN_GROUPS,
          days: BREAKDOWN_REFRESH_DAYS,
          level: "ad",
        });
      } catch (e) {
        await markSync(id, "insights", e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    objects: async (client, id) => {
      // Reference objects + change history are supplementary; per-edge errors are already
      // isolated inside the jobs, so a failure here never fails the account's core sync.
      try {
        await syncEdges(client, id);
        await syncActivities(client, id, { days: 90 });
        await syncLeadForms(client, id);
      } catch (e) {
        console.error(`[sync] objects ${id} failed:`, e instanceof Error ? e.message : e);
      }
    },
  };
}

/** Advance one chunk of every historical dataset (insights ×4 levels, breakdowns ×2) for one
 *  account. Insight history uses async report runs so it lands on Meta's async budget. */
export async function backfillAccount(
  client: InsightsClient,
  id: string,
  today: Date,
): Promise<boolean> {
  // Clamp the backfill floor to when the account was created — no point walking empty months
  // before it existed (a week-old account then finishes in ~1 chunk instead of days).
  const [acct] = await db
    .select({ created: schema.accounts.createdTime })
    .from(schema.accounts)
    .where(eq(schema.accounts.id, id));
  const createdDate = acct?.created ? acct.created.toISOString().slice(0, 10) : undefined;
  let advanced = false;
  for (const level of LEVELS) {
    if (
      await backfillStep(
        id,
        `insights:${level}`,
        BACKFILL_DAYS,
        today,
        (s, u) => syncInsightsRange(client, id, level, s, u, false, true),
        createdDate,
      )
    )
      advanced = true;
  }
  for (const level of ["account", "campaign"] as const) {
    if (
      await backfillStep(
        id,
        `breakdown:${level}`,
        BREAKDOWN_BACKFILL_DAYS,
        today,
        (s, u) =>
          syncBreakdowns(client, id, {
            groups: STANDARD_BREAKDOWN_GROUPS,
            level,
            since: s,
            until: u,
          }),
        createdDate,
      )
    )
      advanced = true;
  }
  return advanced;
}

/** Bounded-concurrency map: `n` workers pull from a shared queue until it drains. */
export async function mapPool<T>(
  items: T[],
  n: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let i = 0;
  const worker = async () => {
    while (i < items.length) await fn(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

let running = false;

/**
 * True while the worker has a pass in flight or a manual request waiting for it — what the UI's
 * "Syncing…" reads. Read from Postgres because the web servers that ask never run a cycle
 * themselves (`requestSync`); a process-local flag there would always say no. A pass still claiming
 * `running` past {@link MAX_CYCLE_MIN} is a worker that died mid-pass, not a sync, so it does not
 * count — the same cut-off the health badge uses.
 */
export async function isSyncRunning(): Promise<boolean> {
  if (await hasSyncRequest()) return true;
  const cycle = await getServiceHealth(CYCLE_SERVICE);
  if (!cycle?.ok || !cycle.note?.endsWith(": running") || !cycle.checkedAt) return false;
  return Date.now() - Date.parse(cycle.checkedAt) <= MAX_CYCLE_MIN * 60_000;
}

/**
 * Minimum spacing between cycles that actually call Meta, enforced ACROSS process restarts.
 *
 * `running` only guards one process. Every deploy restarts the worker, and the loop below refreshes
 * immediately on boot, so a run of deployments used to fire one full sweep of every account each
 * time: on 2026-08-13 six restarts inside 2.5 hours produced six sweeps on top of the hourly
 * schedule. Persisting the last start closes that, because the clock survives the restart.
 */
export const MIN_CYCLE_GAP_MS = 45 * 60_000;

/** Service key the cycle records its start/finish under, for the UI's health badge. */
const CYCLE_SERVICE = "sync-cycle";

/**
 * Separate key holding ONLY the cycle's start time, which is what the cooldown measures.
 *
 * `CYCLE_SERVICE` is rewritten on completion so the badge can show `full: completed`, which means
 * reading the cooldown off it measures start-to-*finish* — the exact opposite of what the comment
 * below promises. A 4h45m full pass then bought itself another 45 minutes of silence after it
 * ended, delaying the core pass that re-checks the token and the Notion board.
 */
const CYCLE_START_SERVICE = "sync-cycle-start";

/**
 * Milliseconds since the last cycle started, in this process or a previous one; null when none
 * ever has. The cooldown below measures this, and the worker resumes its schedule from it after a
 * restart (`worker.ts`).
 *
 * Falls back to the legacy key: on the first run after `sync-cycle-start` was introduced it does
 * not exist yet, and treating "no row" as "no cooldown" would fire a sweep the instant the worker
 * restarts — the exact hazard the floor exists to prevent. The legacy row is start-or-finish, so
 * the fallback can only ever under-report the gap, i.e. err towards skipping.
 */
export async function msSinceCycleStart(): Promise<number | null> {
  return (await msSinceLastCycle(CYCLE_START_SERVICE)) ?? (await msSinceLastCycle(CYCLE_SERVICE));
}

/**
 * One full sync cycle (token health → per-account structure/insights/breakdowns).
 * Re-entrant safe within a process: overlapping calls are skipped. Only the `meta-sync` worker
 * calls it — the web servers queue a request for it (`requestSync`) instead of running one, so
 * every write comes from the one deployed sync build.
 *
 * `force` bypasses the restart cooldown for deliberate human action — a claimed manual request
 * and `--once`. Automatic paths must never pass it.
 */
export async function runCycle(opts: { full?: boolean; force?: boolean } = {}): Promise<boolean> {
  if (running) {
    console.warn("[sync] previous cycle still running; skipping this tick");
    return false;
  }
  if (!opts.force) {
    const since = await msSinceCycleStart();
    if (since !== null && since < MIN_CYCLE_GAP_MS) {
      console.log(
        `[sync] last cycle started ${Math.round(since / 60_000)}m ago; ` +
          `within the ${MIN_CYCLE_GAP_MS / 60_000}m floor — skipping (restart or duplicate tick)`,
      );
      return false;
    }
  }
  running = true;
  try {
    // Stamped BEFORE any Meta call so the cooldown measures spacing between bursts, not between
    // completions — a 4h full pass must not license a second sweep the moment it ends.
    await recordServiceHealth(CYCLE_START_SERVICE, true, opts.full ? "full" : "core");
    await recordServiceHealth(CYCLE_SERVICE, true, opts.full ? "full: running" : "core: running");
    // Before any sync write: rows stored in a billing currency are converted to USD first, or this
    // pass would merge USD fields into them (`convertLegacyFx`). A no-op once nothing is left. A
    // failure (rate source down) is logged and retried next cycle; a row the hourly pass converts
    // meanwhile is whole again after the next daily full pass, which replaces every field.
    try {
      const fx = await convertLegacyFx();
      if (fx.accounts || fx.unpriced)
        console.log("[sync] legacy USD conversion:", JSON.stringify(fx));
    } catch (e) {
      console.error("[sync] legacy USD conversion failed:", e);
    }
    // Notion client board first: independent of Meta credentials and non-fatal.
    try {
      const n = await syncClients();
      if (n !== null) {
        console.log(`[sync] notion clients: ${n}`);
        await recordServiceHealth("notion", true, null);
      }
    } catch (e) {
      console.error("[sync] notion clients failed:", e);
      await recordServiceHealth("notion", false, e instanceof Error ? e.message : String(e));
    }

    const connections = await listConnections({ enabledOnly: true });
    if (!connections.length) {
      console.warn(
        "[sync] no Meta connections configured — add one on the Settings page; skipping cycle",
      );
      await recordServiceHealth(CYCLE_SERVICE, false, "no Meta connections configured");
      // `true`: the cycle DID start and consumed its slot. Only the cooldown skip returns false.
      return true;
    }
    // Keep the API event log bounded — it's a recent-activity view, not an audit trail.
    await pruneSyncEvents().catch((e) => console.error("[sync] prune events failed:", e));

    // Every connection checks its token and lists its accounts. Each BM has its own app, hence its
    // own rate limits, so they share nothing and run side by side.
    const opened = await Promise.all(connections.map(openConnection));
    const failures = new Map<string, string>();
    const live: OpenConnection[] = [];
    for (const o of opened) {
      if ("error" in o) failures.set(o.conn.id, o.error);
      else live.push(o);
    }

    // One reader per account, even when an account is shared into several BMs.
    const accountRows = await db
      .select({ id: schema.accounts.id, connectionId: schema.accounts.connectionId })
      .from(schema.accounts);
    const owner = new Map(accountRows.map((r) => [r.id, r.connectionId]));
    const changed = resolveOwners(
      live.map((l) => ({ connectionId: l.conn.id, bmId: l.conn.bmId, accounts: l.seen })),
      owner,
    );
    await assignOwners(changed);
    for (const [id, connectionId] of changed) owner.set(id, connectionId);
    // What each connection refreshes: the accounts it saw this cycle AND now owns. An account it
    // owns but no longer sees was taken off its system user — its token cannot read it any more.
    const readable = new Map(
      live.map((l) => [
        l.conn.id,
        l.seen.map((a) => a.id).filter((id) => owner.get(id) === l.conn.id),
      ]),
    );

    const structured = await getStructuredAccountIds();
    // Skip already-synced disabled accounts on the hourly CORE refresh: they produce no new data,
    // the backfill finishes their history, and enumeration keeps status current so they rejoin
    // instantly when re-enabled. The daily FULL pass still refreshes them. Read after enumeration,
    // so a status that changed this cycle already counts.
    const disabled = opts.full
      ? new Set<string>()
      : new Set(
          (
            await db
              .select({ id: schema.accounts.id, status: schema.accounts.status })
              .from(schema.accounts)
          )
            .filter((a) => accountStatus(a.status) === "DISABLED")
            .map((a) => a.id),
        );
    const jobs = buildRefreshJobs(opts.full ?? false);
    const outcomes = await Promise.allSettled(
      live.map(async (l): Promise<string | null> => {
        const ordered = orderUnsyncedFirst(readable.get(l.conn.id) ?? [], structured);
        const refreshIds = refreshAccountIds(ordered, disabled, structured, opts.full ?? false);
        const fresh = refreshIds.reduce((n, id) => (structured.has(id) ? n : n + 1), 0);
        const skipped = ordered.length - refreshIds.length;
        console.log(
          `[sync] ${l.conn.label}: ${opts.full ? "full" : "core"} refresh of ${refreshIds.length} ` +
            `accounts (${fresh} never synced → first${skipped ? `, ${skipped} disabled skipped` : ""})`,
        );
        try {
          await runOnce({ client: l.client, accountIds: refreshIds, jobs });
          return null;
        } catch (e) {
          // Meta is failing everything for this app, or its token died mid-pass. Stop this
          // connection; the others carry on.
          if (e instanceof MetaAuthError || e instanceof MetaCircuitOpenError) {
            console.error(`[sync] ${l.conn.label}: stopped early:`, e.message);
            return e.message;
          }
          throw e;
        } finally {
          // Persist the tier seen on this app's live headers so its next cycle sizes pacing
          // correctly (a downgrade after an app swap pulls concurrency back down automatically).
          await recordObservedTier(l.conn.id, l.client.observedTier());
        }
      }),
    );
    let unexpected: unknown = null;
    for (const [i, outcome] of outcomes.entries()) {
      if (outcome.status === "fulfilled") {
        if (outcome.value !== null) failures.set(live[i].conn.id, outcome.value);
        continue;
      }
      const reason = outcome.reason;
      failures.set(live[i].conn.id, reason instanceof Error ? reason.message : String(reason));
      unexpected ??= reason;
    }
    for (const conn of connections)
      await recordConnectionSync(conn.id, failures.get(conn.id) ?? null);
    const ownedCount = new Map<string, number>();
    for (const connectionId of owner.values())
      if (connectionId !== null)
        ownedCount.set(connectionId, (ownedCount.get(connectionId) ?? 0) + 1);
    await notifyConnectionChanges(connections, failures, ownedCount).catch((e) =>
      console.error("[sync] connection alert failed:", e),
    );
    if (unexpected !== null) throw unexpected;

    const skipped = connections
      .filter((c) => failures.has(c.id))
      .map((c) => `${c.label} (${failures.get(c.id)})`);
    const completed = live.filter((l) => !failures.has(l.conn.id));
    if (!completed.length) {
      // Nothing was refreshed: stop here rather than continuing into alert detection and the Notion
      // push on data we know is stale. Recorded as a service failure, not just a log line — a token
      // that dies overnight otherwise shows only as data quietly going stale (a 15h outage did).
      const note = skipped.join("; ");
      console.error("[sync] no connection refreshed:", note);
      await recordServiceHealth(CYCLE_SERVICE, false, note);
      return true;
    }
    // Accounts whose data this cycle did not refresh — a failed or disabled connection, or none at
    // all. Their latest day is missing, which the alert rules would read as spend collapsing to zero.
    const completedIds = new Set(completed.map((l) => l.conn.id));
    const stale = [...owner]
      .filter(([, connectionId]) => connectionId === null || !completedIds.has(connectionId))
      .map(([id]) => id);

    // Remove whatever the ingest filters could not see BEFORE anything reads these tables: an
    // excluded campaign must not reach alert detection, the Notion push, or a dashboard mid-cycle.
    // A quiet sweep is all zeroes and logs nothing — see `src/sync/exclusions.ts`.
    try {
      const purged = await purgeExcluded();
      const rows = purged.insightRows + purged.breakdownRows + purged.activities + purged.overrides;
      if (purged.campaigns || purged.adSets || purged.ads || rows)
        console.log(
          `[sync] exclusions: purged ${purged.campaigns} campaign(s), ${purged.adSets} ad set(s), ` +
            `${purged.ads} ad(s), ${purged.adCreatives} creative(s), ${purged.insightRows} insight row(s), ` +
            `${purged.breakdownRows} breakdown row(s), ${purged.activities} activity row(s)`,
        );
    } catch (e) {
      console.error("[sync] exclusion purge failed:", e);
    }
    try {
      const n = await detectSpendDropAlerts({ skip: stale });
      if (n > 0) console.log(`[sync] alerts: ${n} new spend-drop alert(s)`);
    } catch (e) {
      console.error("[sync] alert detection failed:", e);
    }
    // Account-level alerts: disabled, nearly out of prepaid budget, and active-but-stopped. Runs
    // every cycle so a disable or a drained account surfaces within the hour.
    try {
      const a = await detectAccountAlerts({ skip: stale });
      const total = a.account_disabled + a.low_funds + a.no_spend;
      if (total > 0)
        console.log(
          `[sync] alerts: ${a.account_disabled} disabled, ${a.low_funds} low-funds, ${a.no_spend} no-spend`,
        );
    } catch (e) {
      console.error("[sync] account alert detection failed:", e);
    }
    // Contested campaigns nobody owns: their spend is excluded from every client's figures, so the
    // exclusion has to be visible somewhere other than the one client page it sits under.
    try {
      const u = await detectUnassignedSpendAlerts();
      if (u > 0) console.log(`[sync] alerts: ${u} new unassigned-spend alert(s)`);
    } catch (e) {
      console.error("[sync] unassigned spend alert detection failed:", e);
    }
    // Feeds the board's Destination URL column and every ad's image. Creatives are immutable, so
    // this only ever fetches ids it has never seen — three fields, by id, for any stored ad's
    // creative. Each connection fetches its own accounts' creatives: no other BM's token can read
    // them.
    for (const l of completed) {
      const accountIds = readable.get(l.conn.id) ?? [];
      try {
        const cs = await syncCreativeSpecs(l.client, accountIds);
        if (cs.fetched || cs.unavailable || cs.failed)
          console.log(
            `[sync] ${l.conn.label}: creative specs: ${cs.fetched} fetched, ${cs.unavailable} unavailable, ` +
              `${cs.failed} failed (of ${cs.missing} missing)`,
          );
      } catch (e) {
        console.error(`[sync] ${l.conn.label}: creative spec sync failed:`, e);
      }
      // After the specs, because it reads them: a spec names its image by hash, and without a URL
      // an image ad has no thumbnail. The same shape — a catch-up once, then only creatives never seen.
      try {
        const ci = await syncCreativeImages(l.client, accountIds);
        if (ci.resolved || ci.unknown || ci.refused || ci.failed)
          console.log(
            `[sync] ${l.conn.label}: creative images: ${ci.resolved} resolved, ${ci.unknown} unknown to Meta, ` +
              `${ci.refused} refused, ${ci.failed} failed, ${ci.imageless} with no image ` +
              `(of ${ci.missing} missing)`,
          );
      } catch (e) {
        console.error(`[sync] ${l.conn.label}: creative image sync failed:`, e);
      }
    }
    // After the images, because it copies them: a creative only has something to mirror once the
    // step above has given it a URL. The mirror holds its own daily cap, so this can run every cycle.
    try {
      const m = await triggerCreativeMirror({
        url: env().CREATIVE_MIRROR_URL,
        key: env().CREATIVE_MIRROR_KEY,
      });
      if (m && (m.uploaded || m.reused || m.unreachable || m.failed || m.capReached))
        console.log(
          `[sync] creative mirror: ${m.uploaded} uploaded, ${m.reused} reused, ` +
            `${m.unreachable} unreachable, ${m.failed} failed — ${m.uploadsToday}/${m.cap} uploads today` +
            `${m.capReached ? " (cap reached)" : ""}`,
        );
    } catch (e) {
      console.error("[sync] creative mirror failed:", e);
    }
    // Daily only: push the deliverable daily budget and trailing spend back onto the Notion board.
    // Runs after the refresh above so the campaign/ad-set/account rows it reads are current.
    if (opts.full) {
      try {
        const b = await syncNotionDailyBudgets();
        if (b) {
          const note =
            `${b.updated} updated, ${b.unchanged} unchanged, ${b.skipped} skipped` +
            `${b.columnsTouched.length ? `, ${b.columnsTouched.join("; ")}` : ""}` +
            `${b.warning ? ` — ${b.warning}` : ""}`;
          console.log(`[sync] notion daily budgets: ${note}`);
          await recordServiceHealth("notion-budget", b.warning === null, note);
        }
      } catch (e) {
        console.error("[sync] notion daily budget push failed:", e);
        await recordServiceHealth(
          "notion-budget",
          false,
          e instanceof Error ? e.message : String(e),
        );
      }
    }
    console.log("[sync] cycle done");
    await recordServiceHealth(
      CYCLE_SERVICE,
      true,
      `${opts.full ? "full" : "core"}: completed` +
        (skipped.length
          ? ` — ${skipped.length} of ${connections.length} connections skipped: ${skipped.join("; ")}`
          : ""),
    );
    return true;
  } catch (e) {
    // Without this a pass that threw would read `running` until the next one started, and the UI
    // would show "Syncing…" (and refuse "Sync now") for the rest of the hour.
    await recordServiceHealth(
      CYCLE_SERVICE,
      false,
      `${opts.full ? "full" : "core"}: failed — ${e instanceof Error ? e.message : String(e)}`,
    ).catch(() => undefined);
    throw e;
  } finally {
    running = false;
  }
}

/**
 * Advance the historical backfill in bounded parallel (tier-sized concurrency). Runs separately from
 * the hourly refresh so deep history never delays recent data, and stops at `deadlineMs` (the worker
 * passes the time left until the next refresh) or as soon as `interrupted` says so (a manual sync
 * request is waiting). Uses a wider-concurrency limiter than the refresh to overlap the async
 * report polling latency.
 *
 * Account selection is the SAME rule the hourly core refresh applies (`refreshAccountIds`): an
 * already-structured DISABLED account is skipped. It previously ran over every account in the
 * database — 203 of them, against 95 on the core pass — so the majority of backfill traffic was
 * spent walking years of history for accounts that are disabled and will never produce another row.
 * A disabled account keeps whatever history it already has, and re-enabling it puts it straight back
 * in scope because enumeration keeps `accounts.status` current.
 */
export async function runBackfillCycle(
  deadlineMs?: number,
  interrupted: () => boolean = () => false,
): Promise<void> {
  // A connection whose token is known dead would only trip its circuit breaker; the refresh cycle
  // re-checks it hourly and brings it back here once it passes.
  const connections = (await listConnections({ enabledOnly: true })).filter(
    (c) => c.isValid !== false,
  );
  if (!connections.length) return;
  // Never a CSV-imported account: no token can read it (see the enumeration fallback in
  // `openConnection`), and backfilling it would only advance empty checkpoints.
  const rows = await db
    .select({
      id: schema.accounts.id,
      status: schema.accounts.status,
      connectionId: schema.accounts.connectionId,
    })
    .from(schema.accounts)
    .where(
      notInArray(
        schema.accounts.id,
        db.select({ id: schema.importBatches.accountId }).from(schema.importBatches),
      ),
    );
  const structured = await getStructuredAccountIds();
  const disabled = new Set(
    rows.filter((a) => accountStatus(a.status) === "DISABLED").map((a) => a.id),
  );
  const pastDeadline = (): boolean =>
    (deadlineMs !== undefined && Date.now() >= deadlineMs) || interrupted();
  // Separate apps, separate budgets: each connection backfills its own accounts concurrently.
  await Promise.all(
    connections.map((conn) =>
      backfillConnection(
        conn,
        rows.filter((r) => r.connectionId === conn.id).map((r) => r.id),
        structured,
        disabled,
        pastDeadline,
      ),
    ),
  );
}

async function backfillConnection(
  conn: MetaConnection,
  accountIds: string[],
  structured: Set<string>,
  disabled: Set<string>,
  pastDeadline: () => boolean,
): Promise<void> {
  const ids = refreshAccountIds(
    orderUnsyncedFirst(accountIds, structured),
    disabled,
    structured,
    false,
  );
  if (!ids.length) return;
  const skipped = accountIds.length - ids.length;
  if (skipped > 0)
    console.log(
      `[backfill] ${conn.label}: ${ids.length} accounts (${skipped} already-synced disabled skipped)`,
    );
  const pacing = pacingFor(normalizeTier(conn.tier));
  const client = buildClient(conn, new Limiter(pacing.backfill.http, pacing.backfill.intervalMs));
  // Advance every account by one chunk per pass, looping until nothing is left to backfill or the
  // deadline hits (each pass no-ops cheaply for already-complete accounts). Parallel metric groups
  // + the wider limiter make a pass fast, so full history clears in a few passes instead of one
  // chunk per hourly cycle.
  let advanced = true;
  // Set when Meta itself is failing for this app, so its pass stops instead of retrying the same
  // broken window once per remaining account. Other connections are unaffected.
  let halted: Error | null = null;
  while (advanced && !pastDeadline() && !halted) {
    advanced = false;
    const today = new Date();
    await mapPool(ids, pacing.backfill.accounts, async (id) => {
      if (pastDeadline() || halted) return;
      try {
        if (await backfillAccount(client, id, today)) advanced = true;
      } catch (e) {
        if (e instanceof MetaAuthError || e instanceof MetaCircuitOpenError) {
          halted = e;
          return;
        }
        console.error(`[backfill] ${id} failed:`, e instanceof Error ? e.message : e);
      }
    });
  }
  if (halted) console.error(`[backfill] ${conn.label}: stopped early:`, (halted as Error).message);
  await recordObservedTier(conn.id, client.observedTier());
}
