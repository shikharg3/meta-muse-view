import { test, expect, beforeEach } from "bun:test";
import { sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { wipeSyncedData } from "./reset";

beforeEach(async () => {
  await db.execute(sql`
    truncate table
      accounts, campaigns, insights_daily, sync_state, meta_connections cascade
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
