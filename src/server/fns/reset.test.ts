import { test, expect, beforeEach } from "bun:test";
import { sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { wipeSyncedData } from "./reset";

beforeEach(async () => {
  await db.execute(sql`
    truncate table
      accounts, campaigns, ad_sets, ads, insights_daily, insights_breakdown_daily, sync_state,
      meta_connections, import_batches cascade
  `);
});

test("wipeSyncedData clears synced data and token health but keeps the connections", async () => {
  await db.insert(schema.accounts).values({ id: "act_1", name: "A" });
  await db.insert(schema.campaigns).values({ id: "c1", accountId: "act_1", name: "C" });
  await db.insert(schema.insightsDaily).values({
    level: "account",
    entityId: "act_1",
    date: "2026-06-01",
    accountId: "act_1",
  });
  await db.insert(schema.syncState).values({ accountId: "act_1", status: "ok" });
  await db.insert(schema.metaConnections).values({
    id: "c1",
    label: "DOT",
    bmId: "1",
    appId: "123",
    appSecretEnc: "x",
    tokenEnc: "y",
    checkedAt: new Date(),
    isValid: true,
    tier: "standard_access",
    syncError: "boom",
  });

  await wipeSyncedData();

  expect(await db.select().from(schema.accounts)).toHaveLength(0);
  expect(await db.select().from(schema.campaigns)).toHaveLength(0);
  expect(await db.select().from(schema.insightsDaily)).toHaveLength(0);
  expect(await db.select().from(schema.syncState)).toHaveLength(0);
  const [conn] = await db.select().from(schema.metaConnections);
  expect(conn.appId).toBe("123");
  expect(conn.tokenEnc).toBe("y");
  // A wiped tier puts the app back on conservative pacing until the next cycle re-observes it.
  expect(conn.tier).toBeNull();
  expect(conn.checkedAt).toBeNull();
  expect(conn.syncError).toBeNull();
}, 30000);

test("wipeSyncedData keeps CSV-imported accounts and their rows", async () => {
  // The resync cannot restore an imported account (the token cannot read it), so the wipe must not
  // destroy it — while the Meta account beside it is still wiped as before.
  await db.insert(schema.accounts).values([
    { id: "act_meta", name: "Meta" },
    { id: "act_imp", name: "Imported" },
  ]);
  // An upload is what makes an account imported; its `source` stays 'meta' like any other.
  await db.insert(schema.importBatches).values({
    id: "b1",
    accountId: "act_imp",
    fileSha256: "x",
    dateFrom: "2026-06-01",
    dateTo: "2026-06-01",
    rowsByLevel: { account: 1, campaign: 0, adset: 0, ad: 0 },
    spend: 42,
    uploadedBy: "test",
  });
  await db.insert(schema.campaigns).values([
    { id: "c_meta", accountId: "act_meta", name: "M" },
    { id: "c_imp", accountId: "act_imp", name: "I" },
  ]);
  await db.insert(schema.insightsDaily).values([
    { level: "account", entityId: "act_meta", date: "2026-06-01", accountId: "act_meta" },
    { level: "account", entityId: "act_imp", date: "2026-06-01", accountId: "act_imp", spend: 42 },
  ]);

  await wipeSyncedData();

  const accounts = await db.select().from(schema.accounts);
  expect(accounts.map((a) => [a.id, a.source])).toEqual([["act_imp", "meta"]]);
  expect((await db.select().from(schema.campaigns)).map((c) => c.id)).toEqual(["c_imp"]);
  const insights = await db.select().from(schema.insightsDaily);
  expect(insights.map((i) => [i.entityId, i.spend])).toEqual([["act_imp", 42]]);
}, 30000);
