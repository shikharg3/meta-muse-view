import { z } from "zod";
import { resetAndResync as resetAndResyncImpl, triggerSync } from "@/server/fns/reset";
import {
  fetchSettings,
  runNotionSync,
  saveChatForm,
  saveNotionForm,
  saveTelegramForm,
  verifyTelegramChat,
} from "@/server/fns/settings";
import {
  deleteMetaConnectionById,
  fetchMetaConnections,
  saveMetaConnectionForm,
  testMetaConnectionById,
} from "@/server/fns/meta-connections";
import { defineOp } from "../registry";

/**
 * Settings ops: stored credentials, the manual sync triggers, and the integration self-tests.
 *
 * Every delegate calls `requireAdmin()` itself, so authorisation is unchanged by the move — the
 * wrappers these replace carried none.
 *
 * Secrets (`appSecret`, `token`) are write-only from the UI: on an update the delegate keeps the
 * stored value when the field is blank or absent (`saveConnection` in `src/lib/meta-connections.ts`).
 * They therefore stay optional here, and the schemas must not default an absent secret to `""` —
 * that would still be treated as "keep", but it would make the wire shape claim the client sent a
 * secret it did not.
 *
 * Required text fields are plain `z.string()` rather than `.min(1)`: the delegates decide what a
 * blank value means (`saveNotionForm` returns `{ok:false}` for an unparseable board URL, an empty
 * `accountIds` legitimately clears the list), and tightening the schema would turn those returned
 * errors into thrown ones.
 */

export const getSettings = defineOp({
  name: "getSettings",
  mode: "read",
  handler: () => fetchSettings(),
});

/** Every Meta connection (one per Business Manager), with its health. Secrets never leave. */
export const listMetaConnections = defineOp({
  name: "listMetaConnections",
  mode: "read",
  handler: () => fetchMetaConnections(),
});

/** Create (no `id`) or update one connection. Refusals return `{ok:false,error}`. */
export const saveMetaConnection = defineOp({
  name: "saveMetaConnection",
  mode: "write",
  input: z.object({
    id: z.string().optional(),
    label: z.string(),
    bmId: z.string(),
    appId: z.string(),
    appSecret: z.string().optional(),
    token: z.string().optional(),
    apiVersion: z.string().optional(),
    /** Comma/space separated; blank = every account assigned to the system user. */
    accountIds: z.string(),
    enabled: z.boolean(),
  }),
  handler: (input) => saveMetaConnectionForm(input),
});

/** Remove a connection; its accounts keep their history and stop refreshing. */
export const deleteMetaConnection = defineOp({
  name: "deleteMetaConnection",
  mode: "write",
  input: z.object({ id: z.string().min(1) }),
  handler: (input) => deleteMetaConnectionById(input),
});

/** Check a saved connection with Meta and record the verdict. `write`: it updates token health. */
export const testMetaConnection = defineOp({
  name: "testMetaConnection",
  mode: "write",
  input: z.object({ id: z.string().min(1) }),
  handler: (input) => testMetaConnectionById(input),
});

/** Wipes all synced data (keeps credentials) and asks the meta-sync worker for a full resync. */
export const resetAndResync = defineOp({
  name: "resetAndResync",
  mode: "write",
  handler: () => resetAndResyncImpl(),
});

/** Asks the meta-sync worker for a core refresh (headline metrics) within seconds; no wipe. */
export const syncNow = defineOp({
  name: "syncNow",
  mode: "write",
  handler: () => triggerSync(),
});

export const saveNotionSettings = defineOp({
  name: "saveNotionSettings",
  mode: "write",
  input: z.object({ token: z.string().optional(), board: z.string() }),
  handler: (input) => saveNotionForm(input),
});

export const syncNotionNow = defineOp({
  name: "syncNotionNow",
  mode: "write",
  handler: () => runNotionSync(),
});

export const saveChatSettings = defineOp({
  name: "saveChatSettings",
  mode: "write",
  input: z.object({ token: z.string().optional(), model: z.string(), effort: z.string() }),
  handler: (input) => saveChatForm(input),
});

export const saveTelegramSettings = defineOp({
  name: "saveTelegramSettings",
  mode: "write",
  input: z.object({ token: z.string().optional(), chatId: z.string() }),
  handler: (input) => saveTelegramForm(input),
});

export const verifyTelegram = defineOp({
  name: "verifyTelegram",
  mode: "write",
  handler: () => verifyTelegramChat(),
});
