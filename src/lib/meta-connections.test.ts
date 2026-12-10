import { test, expect, beforeEach } from "bun:test";
import { sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import {
  connectionViews,
  deleteConnection,
  listConnections,
  parseAccountIds,
  resolveOwners,
  saveConnection,
  type Sighting,
} from "./meta-connections";

const seen = (connectionId: string, bmId: string, ...accounts: [string, string | null][]) =>
  ({
    connectionId,
    bmId,
    accounts: accounts.map(([id, businessId]) => ({ id, businessId })),
  }) satisfies Sighting;

test("an account shared into several BMs is read by the connection of the BM that owns it", () => {
  const changed = resolveOwners(
    [seen("a", "1", ["act_1", null]), seen("b", "2", ["act_1", "2"])],
    new Map([["act_1", "a"]]),
  );
  expect(changed).toEqual(new Map([["act_1", "b"]]));
});

test("without an owning BM, the current reader keeps the account — no flapping between cycles", () => {
  const changed = resolveOwners(
    [seen("a", "1", ["act_1", null]), seen("b", "2", ["act_1", null])],
    new Map([["act_1", "b"]]),
  );
  expect(changed.size).toBe(0);
});

test("a new account goes to the first connection that sees it", () => {
  const changed = resolveOwners(
    [seen("a", "1", ["act_9", null]), seen("b", "2", ["act_9", null])],
    new Map(),
  );
  expect(changed).toEqual(new Map([["act_9", "a"]]));
});

test("an account no token saw keeps its reader, so a dead BM does not orphan its accounts", () => {
  // Connection "dead" contributed no sighting this cycle (its token failed).
  const changed = resolveOwners(
    [seen("live", "1", ["act_1", null])],
    new Map([
      ["act_1", "live"],
      ["act_2", "dead"],
    ]),
  );
  expect(changed.size).toBe(0);
});

test("an account moves to a live connection when its old reader no longer sees it", () => {
  const changed = resolveOwners([seen("live", "1", ["act_2", null])], new Map([["act_2", "dead"]]));
  expect(changed).toEqual(new Map([["act_2", "live"]]));
});

test("parseAccountIds normalises bare numbers, dedupes, and names the first bad entry", () => {
  expect(parseAccountIds("act_1, 2  act_1\n3")).toEqual({ ids: ["act_1", "act_2", "act_3"] });
  expect(parseAccountIds("")).toEqual({ ids: [] });
  expect(parseAccountIds("act_1, nope")).toEqual({ bad: "nope" });
});

const input = (over: Partial<Parameters<typeof saveConnection>[0]> = {}) => ({
  label: "DOT",
  bmId: "100",
  appId: "200",
  appSecret: "SECRETvalue",
  token: "TOKENvalue",
  accountIds: "",
  enabled: true,
  ...over,
});

beforeEach(async () => {
  await db.execute(sql`truncate table meta_connections, accounts cascade`);
});

test("a new connection needs both secrets", async () => {
  expect(await saveConnection(input({ token: "" }))).toEqual({
    ok: false,
    error: "A new connection needs its app secret and system-user token.",
  });
  expect(await db.select().from(schema.metaConnections)).toHaveLength(0);
});

test("one Meta app per BM: a second BM on the same app is refused, as is a repeated BM", async () => {
  expect((await saveConnection(input())).ok).toBe(true);
  const sameApp = await saveConnection(input({ label: "Two", bmId: "101" }));
  expect(sameApp).toEqual({
    ok: false,
    error: 'App 200 already belongs to "DOT" — each Business Manager needs its own Meta app.',
  });
  const sameBm = await saveConnection(input({ label: "Two", appId: "201" }));
  expect(sameBm).toEqual({ ok: false, error: 'Business Manager 100 is already "DOT".' });
});

test("an update with blank secrets keeps them; a new token clears what was observed about the old", async () => {
  const created = await saveConnection(input());
  if (!created.ok) throw new Error(created.error);
  await db.update(schema.metaConnections).set({
    tier: "standard_access",
    isValid: true,
    checkedAt: new Date(),
  });

  await saveConnection(input({ id: created.id, label: "Renamed", appSecret: "", token: "" }));
  let [conn] = await listConnections();
  expect(conn.label).toBe("Renamed");
  expect(conn.appSecret).toBe("SECRETvalue");
  expect(conn.token).toBe("TOKENvalue");
  expect(conn.tier).toBe("standard_access"); // same token, same app: the tier still holds

  await saveConnection(input({ id: created.id, appSecret: "", token: "NEWtoken" }));
  [conn] = await listConnections();
  expect(conn.token).toBe("NEWtoken");
  // A swapped token may sit on a dev-tier app: pace conservatively until the tier is re-observed.
  expect(conn.tier).toBeNull();
  expect(conn.isValid).toBeNull();
});

test("the admin view counts each connection's accounts and never carries a secret", async () => {
  const created = await saveConnection(input({ accountIds: "1, act_2" }));
  if (!created.ok) throw new Error(created.error);
  await db.insert(schema.accounts).values([
    { id: "act_1", name: "A", connectionId: created.id },
    { id: "act_2", name: "B", connectionId: created.id },
    { id: "act_3", name: "C" },
  ]);
  const [view] = await connectionViews();
  expect(view.accounts).toBe(2);
  expect(view.accountIds).toEqual(["act_1", "act_2"]);
  expect(view.tokenValid).toBeNull(); // never checked is not "valid"
  const wire = JSON.stringify(view);
  expect(wire).not.toContain("SECRETvalue");
  expect(wire).not.toContain("TOKENvalue");
});

test("deleting a connection keeps its accounts and frees them for another reader", async () => {
  const created = await saveConnection(input());
  if (!created.ok) throw new Error(created.error);
  await db.insert(schema.accounts).values({ id: "act_1", name: "A", connectionId: created.id });
  expect(await deleteConnection(created.id)).toEqual({ ok: true, label: "DOT" });
  const accounts = await db.select().from(schema.accounts);
  expect(accounts).toHaveLength(1);
  expect(accounts[0].connectionId).toBeNull();
  expect(await deleteConnection(created.id)).toEqual({
    ok: false,
    error: "That connection no longer exists.",
  });
});
