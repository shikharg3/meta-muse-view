import { test, expect, beforeEach } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import {
  isFirstInsightsSync,
  markSync,
  recordTokenHealth,
  getCheckpoint,
  setCheckpoint,
  recordSyncEvent,
  getRecentSyncEvents,
  pruneSyncEvents,
  recordObservedTier,
  recordServiceHealth,
  getServiceHealth,
  requestSync,
  hasSyncRequest,
  takeSyncRequest,
} from "./state";
import type { InsightsClient } from "@/meta/types";

beforeEach(async () => {
  await db.execute(
    sql`truncate table sync_state, meta_connections, sync_checkpoints, sync_events, service_health cascade`,
  );
});

const connection = async (id: string, bmId: string) => {
  await db
    .insert(schema.metaConnections)
    .values({ id, label: id, bmId, appId: bmId, appSecretEnc: "x", tokenEnc: "y" });
};
const connectionRow = async (id: string) =>
  (await db.select().from(schema.metaConnections).where(eq(schema.metaConnections.id, id)))[0];

test("markSync advances a phase timestamp only on success", async () => {
  await markSync("act_1", "structure", null);
  await markSync("act_1", "insights", "boom");
  const [row] = await db.select().from(schema.syncState);
  expect(row.status).toBe("error");
  expect(row.lastError).toBe("boom");
  expect(row.lastStructureSync).not.toBeNull();
  expect(row.lastInsightsSync).toBeNull();
});

test("recordTokenHealth stores the debug_token result on that connection only", async () => {
  await connection("a", "1");
  await connection("b", "2");
  const client = {
    debugToken: async () => ({ is_valid: true, scopes: ["ads_read"] }),
  } as InsightsClient;
  await recordTokenHealth("a", client);
  const a = await connectionRow("a");
  expect(a.isValid).toBe(true);
  expect(a.scopes).toEqual(["ads_read"]);
  expect(a.checkedAt).not.toBeNull();
  expect((await connectionRow("b")).checkedAt).toBeNull();
});

test("isFirstInsightsSync flips only after a successful insights sync", async () => {
  expect(await isFirstInsightsSync("act_1")).toBe(true);
  await markSync("act_1", "structure", null);
  expect(await isFirstInsightsSync("act_1")).toBe(true);
  await markSync("act_1", "insights", "boom");
  expect(await isFirstInsightsSync("act_1")).toBe(true);
  await markSync("act_1", "insights", null);
  expect(await isFirstInsightsSync("act_1")).toBe(false);
}, 20000);

test("checkpoints round-trip and patch only provided fields", async () => {
  expect(await getCheckpoint("act_1", "insights:ad")).toBeNull();
  await setCheckpoint("act_1", "insights:ad", { backfilledThrough: "2025-01-01" });
  expect(await getCheckpoint("act_1", "insights:ad")).toEqual({
    backfilledThrough: "2025-01-01",
    cursor: null,
  });
  // Patching cursor must not clobber the existing backfilledThrough.
  await setCheckpoint("act_1", "insights:ad", { cursor: "run_42" });
  expect(await getCheckpoint("act_1", "insights:ad")).toEqual({
    backfilledThrough: "2025-01-01",
    cursor: "run_42",
  });
}, 20000);

test("sync events round-trip newest-first and prune by age", async () => {
  const now = Date.now();
  await recordSyncEvent({
    kind: "rate_limit",
    code: 17,
    message: "User request limit reached",
    accountId: "act_1",
    retryAfterMin: 5,
    pressure: 96,
    at: now,
  });
  await recordSyncEvent({
    kind: "rate_limit",
    code: 4,
    message: "old throttle",
    accountId: "act_2",
    retryAfterMin: 0,
    pressure: 90,
    at: now - 10 * 86_400_000, // 10 days ago
  });
  const recent = await getRecentSyncEvents(10);
  expect(recent).toHaveLength(2);
  expect(recent[0].code).toBe(17); // newest first
  expect(recent[0].pressure).toBe(96);
  expect(recent[0].accountId).toBe("act_1");

  await pruneSyncEvents(7);
  const afterPrune = await getRecentSyncEvents(10);
  expect(afterPrune).toHaveLength(1); // the 10-day-old event is gone
  expect(afterPrune[0].code).toBe(17);
});

test("observed tier is per connection; a null observation never clobbers it", async () => {
  await connection("a", "1");
  await connection("b", "2");
  await recordObservedTier("a", "standard_access");
  expect((await connectionRow("a")).tier).toBe("standard_access");
  expect((await connectionRow("b")).tier).toBeNull(); // another app's tier is its own
  await recordObservedTier("a", null); // a blank observation must preserve the last known tier
  expect((await connectionRow("a")).tier).toBe("standard_access");
});

test("service health round-trips and upserts one row per service", async () => {
  expect(await getServiceHealth("notion")).toBeNull(); // never run
  await recordServiceHealth("notion", false, "Notion 404: share the board");
  let h = await getServiceHealth("notion");
  expect(h?.ok).toBe(false);
  expect(h?.note).toBe("Notion 404: share the board");
  expect(h?.checkedAt).not.toBeNull();
  await recordServiceHealth("notion", true, null); // recovery upserts the same singleton row
  h = await getServiceHealth("notion");
  expect(h?.ok).toBe(true);
  expect(h?.note).toBeNull();
  expect(await getServiceHealth("other")).toBeNull(); // distinct service is independent
});

test("sync requests coalesce into one row, a full one wins, and a claim empties the queue", async () => {
  expect(await takeSyncRequest()).toBeNull();
  await requestSync("core");
  expect(await hasSyncRequest()).toBe(true);
  // A reset's full resync asked for while "Sync now" waits must not be downgraded to core, and a
  // later core must not downgrade the full.
  await requestSync("full");
  await requestSync("core");
  expect(await takeSyncRequest()).toBe("full");
  expect(await hasSyncRequest()).toBe(false);
  expect(await takeSyncRequest()).toBeNull();
  await requestSync("core");
  expect(await takeSyncRequest()).toBe("core");
});
