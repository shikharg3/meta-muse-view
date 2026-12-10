import { createServerFn } from "@tanstack/react-start";
import {
  fetchSettings,
  saveNotionForm,
  runNotionSync,
  saveChatForm,
  saveTelegramForm,
  verifyTelegramChat,
} from "@/server/fns/settings";
import {
  deleteMetaConnectionById,
  fetchMetaConnections,
  saveMetaConnectionForm,
  testMetaConnectionById,
} from "@/server/fns/meta-connections";
import type { ConnectionInput } from "@/lib/meta-connections";
import { resetAndResync as resetAndResyncImpl, triggerSync } from "@/server/fns/reset";

export const getSettings = createServerFn({ method: "GET" }).handler(() => fetchSettings());

export const listMetaConnections = createServerFn({ method: "GET" }).handler(() =>
  fetchMetaConnections(),
);

export const saveMetaConnection = createServerFn({ method: "POST" })
  .inputValidator((d: ConnectionInput) => d)
  .handler(({ data }) => saveMetaConnectionForm(data));

export const deleteMetaConnection = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string }) => d)
  .handler(({ data }) => deleteMetaConnectionById(data));

export const testMetaConnection = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string }) => d)
  .handler(({ data }) => testMetaConnectionById(data));

/** Wipes all synced data (keeps credentials) and starts a full backfill resync. */
export const resetAndResync = createServerFn({ method: "POST" }).handler(() =>
  resetAndResyncImpl(),
);

/** Kicks a fresh core refresh (headline metrics) from Meta in the background; no wipe. Admin-only. */
export const syncNow = createServerFn({ method: "POST" }).handler(() => triggerSync());

export const saveNotionSettings = createServerFn({ method: "POST" })
  .inputValidator((d: { token?: string; board: string }) => d)
  .handler(({ data }) => saveNotionForm(data));

export const syncNotionNow = createServerFn({ method: "POST" }).handler(() => runNotionSync());

export const saveChatSettings = createServerFn({ method: "POST" })
  .inputValidator((d: { token?: string; model: string; effort: string }) => d)
  .handler(({ data }) => saveChatForm(data));

export const saveTelegramSettings = createServerFn({ method: "POST" })
  .inputValidator((d: { token?: string; chatId: string }) => d)
  .handler(({ data }) => saveTelegramForm(data));

export const verifyTelegram = createServerFn({ method: "POST" }).handler(() =>
  verifyTelegramChat(),
);
