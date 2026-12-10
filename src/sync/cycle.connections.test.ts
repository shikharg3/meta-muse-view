import { test, expect, beforeAll, afterAll } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { saveConnection } from "@/lib/meta-connections";
import { runCycle } from "./cycle";

/**
 * One cycle over two Business Managers where one token is dead. The point of a connection per BM is
 * that this costs only the dead BM's accounts: the live one must still refresh, and the cycle must
 * not report the whole sync as failed.
 *
 * Meta is stubbed at `fetch`, routed by the token each request carries. Every edge the refresh jobs
 * walk answers empty, so the assertions are about routing and health, not ingested rows.
 */
let realFetch: typeof fetch;
const metaCalls: { token: string; path: string }[] = [];

beforeAll(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.hostname !== "graph.facebook.com") return json({ ok: true, result: {} });
    const form = init?.body instanceof URLSearchParams ? init.body : null;
    const token = url.searchParams.get("access_token") ?? form?.get("access_token") ?? "";
    metaCalls.push({ token, path: url.pathname });
    if (url.pathname.endsWith("/debug_token"))
      return json({ data: { is_valid: token !== "DEAD", scopes: ["ads_read"] } });
    if (url.pathname.endsWith("/me/adaccounts"))
      return json({
        data: [{ id: "act_new", name: "New", currency: "USD", account_status: 1 }],
      });
    if (form) return json([]); // batch
    return json({ data: [] });
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

test("a dead BM token stops only that BM; the live one refreshes and owns what it sees", async () => {
  await db.execute(
    sql`truncate table meta_connections, accounts, sync_state, service_health, sync_events cascade`,
  );
  const dead = await saveConnection({
    label: "Dead",
    bmId: "1",
    appId: "11",
    appSecret: "s1",
    token: "DEAD",
    accountIds: "",
    enabled: true,
  });
  const live = await saveConnection({
    label: "Live",
    bmId: "2",
    appId: "22",
    appSecret: "s2",
    token: "LIVE",
    accountIds: "",
    enabled: true,
  });
  if (!dead.ok || !live.ok) throw new Error("setup failed");
  // An account the dead BM already read: it must stay with it, not be orphaned.
  await db.insert(schema.accounts).values({ id: "act_old", name: "Old", connectionId: dead.id });

  expect(await runCycle({ force: true })).toBe(true);

  const conns = new Map((await db.select().from(schema.metaConnections)).map((c) => [c.label, c]));
  expect(conns.get("Dead")?.isValid).toBe(false);
  expect(conns.get("Dead")?.syncError).toBe("Meta token invalid/expired or app blocked");
  expect(conns.get("Live")?.isValid).toBe(true);
  expect(conns.get("Live")?.syncError).toBeNull();
  expect(conns.get("Live")?.syncedAt).not.toBeNull();

  const owners = new Map(
    (await db.select().from(schema.accounts)).map((a) => [a.id, a.connectionId]),
  );
  expect(owners.get("act_new")).toBe(live.id);
  expect(owners.get("act_old")).toBe(dead.id);

  // The dead token was only ever asked to identify itself; the live one did the work.
  expect(
    metaCalls.filter((c) => c.token === "DEAD").every((c) => c.path.endsWith("/debug_token")),
  ).toBe(true);
  expect(metaCalls.some((c) => c.token === "LIVE" && c.path.endsWith("/me/adaccounts"))).toBe(true);
  const [cycle] = await db
    .select()
    .from(schema.serviceHealth)
    .where(eq(schema.serviceHealth.service, "sync-cycle"));
  expect(cycle.ok).toBe(true);
  expect(cycle.note).toBe(
    "core: completed — 1 of 2 connections skipped: Dead (Meta token invalid/expired or app blocked)",
  );
}, 400000);

test("when every BM is down the cycle reports failure instead of a hollow success", async () => {
  await db.execute(sql`truncate table meta_connections, accounts, service_health cascade`);
  const only = await saveConnection({
    label: "Dead",
    bmId: "1",
    appId: "11",
    appSecret: "s1",
    token: "DEAD",
    accountIds: "",
    enabled: true,
  });
  if (!only.ok) throw new Error(only.error);
  await runCycle({ force: true });
  const [cycle] = await db
    .select()
    .from(schema.serviceHealth)
    .where(eq(schema.serviceHealth.service, "sync-cycle"));
  expect(cycle.ok).toBe(false);
  expect(cycle.note).toBe("Dead (Meta token invalid/expired or app blocked)");
}, 400000);
