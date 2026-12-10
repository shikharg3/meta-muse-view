import { eq } from "drizzle-orm";
import { db, schema } from "@/db/client";
import {
  connectionViews,
  deleteConnection,
  getConnection,
  saveConnection,
  type ConnectionInput,
  type MetaConnectionView,
  type SaveResult,
} from "@/lib/meta-connections";
import { MetaClient } from "@/meta/client";
import { requireAdmin, audit } from "./auth";

/**
 * Admin surface for Meta connections — one per Business Manager. Every delegate gates itself, so the
 * op wrappers carry no authorisation of their own. Refusals come back as `{ok:false,error}`, the
 * channel both settings screens read.
 */

export async function fetchMetaConnections(): Promise<MetaConnectionView[]> {
  await requireAdmin();
  return connectionViews();
}

export async function saveMetaConnectionForm(input: ConnectionInput): Promise<SaveResult> {
  await requireAdmin();
  const result = await saveConnection(input);
  if (result.ok)
    await audit(
      "settings.meta",
      `${input.id ? "updated" : "added"} Meta connection "${input.label.trim()}" (BM ${input.bmId.trim()})`,
    );
  return result;
}

export async function deleteMetaConnectionById(input: {
  id: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireAdmin();
  const result = await deleteConnection(input.id);
  if (!result.ok) return result;
  await audit("settings.meta", `removed Meta connection "${result.label}"`);
  return { ok: true };
}

export type TestResult =
  | { ok: true; scopes: string[]; accountsVisible: number }
  | { ok: false; error: string };

/**
 * Check a saved connection against Meta: is the token valid, and how many ad accounts does its
 * system user see. The second number is what onboarding a new BM actually needs to know — a valid
 * token with zero accounts means none were assigned to the system user yet.
 *
 * Records the verdict on the connection, so the health badges move without waiting for a cycle. A
 * token minted for a different app fails here too: `appsecret_proof` is signed with this
 * connection's own secret.
 */
export async function testMetaConnectionById(input: { id: string }): Promise<TestResult> {
  await requireAdmin();
  const conn = await getConnection(input.id);
  if (!conn) return { ok: false, error: "That connection no longer exists." };
  const client = new MetaClient({
    appId: conn.appId,
    appSecret: conn.appSecret,
    token: conn.token,
    version: conn.apiVersion,
  });
  const record = (isValid: boolean, scopes: string[], note: string | null) =>
    db
      .update(schema.metaConnections)
      .set({ checkedAt: new Date(), isValid, scopes, note })
      .where(eq(schema.metaConnections.id, conn.id));
  let scopes: string[];
  try {
    const d = await client.debugToken();
    scopes = d.scopes;
    if (!d.is_valid) {
      await record(false, d.scopes, null);
      return { ok: false, error: "Meta reports this token invalid or expired." };
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await record(false, [], message);
    return { ok: false, error: message };
  }
  await record(true, scopes, null);
  try {
    const accounts = await client.getAccounts();
    return { ok: true, scopes, accountsVisible: accounts.length };
  } catch (e) {
    // The token is fine; listing its accounts is what failed (often a transient rate limit).
    return {
      ok: false,
      error: `Token is valid, but listing its ad accounts failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}
