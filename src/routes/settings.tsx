import { createFileRoute, useRouter, redirect } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { MediaBuyerPanel } from "@/components/settings/MediaBuyerPanel";
import {
  deleteMetaConnection,
  getSettings,
  listMetaConnections,
  resetAndResync,
  saveChatSettings,
  saveMetaConnection,
  saveNotionSettings,
  saveTelegramSettings,
  syncNotionNow,
  syncNow,
  testMetaConnection,
  verifyTelegram,
} from "@/lib/api/settings";
import { getCurrentUser } from "@/lib/api/auth";
import { isAdmin } from "@/lib/auth/roles";
import { sendTestAlert } from "@/lib/api/alerts";
import { CHAT_MODELS, CHAT_EFFORTS } from "@/lib/chat-options";
import { fmtRelTime } from "@/lib/format";
import type { ConnectionInput, MetaConnectionView } from "@/lib/meta-connections";
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Database,
  KeyRound,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  XCircle,
} from "lucide-react";

export const Route = createFileRoute("/settings")({
  head: () => ({ meta: [{ title: "Settings — MetaConsole" }] }),
  loader: async () => {
    const me = await getCurrentUser();
    if (!isAdmin(me?.role)) throw redirect({ to: "/" });
    const [settings, connections] = await Promise.all([getSettings(), listMetaConnections()]);
    return { ...settings, connections };
  },
  component: Settings,
});

function Settings() {
  const s = Route.useLoaderData();
  const router = useRouter();
  const [resetMsg, setResetMsg] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [notion, setNotion] = useState({ token: "", board: s.notion.dbId });
  const [notionMsg, setNotionMsg] = useState<string | null>(null);
  const [chat, setChat] = useState({ token: "", model: s.chat.model, effort: s.chat.effort });
  const [chatMsg, setChatMsg] = useState<string | null>(null);
  const [telegram, setTelegram] = useState({ token: "", chatId: s.telegram.chatId });
  const [telegramMsg, setTelegramMsg] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  // While a resync is in flight, keep the loader data (counts, last sync) fresh.
  useEffect(() => {
    if (!s.syncRunning) return;
    const t = setInterval(() => void router.invalidate(), 5000);
    return () => clearInterval(t);
  }, [s.syncRunning, router]);

  const onReset = async () => {
    if (
      !window.confirm(
        "Delete ALL synced data (accounts, campaigns, stats) and re-download everything with the current Meta connections?",
      )
    )
      return;
    setResetting(true);
    setResetMsg(null);
    try {
      const r = await resetAndResync();
      setResetMsg(
        r.syncStarted
          ? "Data wiped — the sync worker starts a full resync within seconds."
          : "Data wiped — a sync was already running; the full resync follows it.",
      );
    } catch (e) {
      setResetMsg(`Reset failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setResetting(false);
      await router.invalidate();
    }
  };
  const onSyncNow = async () => {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const r = await syncNow();
      setSyncMsg(
        r.started
          ? "Sync requested — the sync worker starts it within seconds."
          : "A sync is already running or queued.",
      );
    } catch (e) {
      setSyncMsg(`Sync failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSyncing(false);
      await router.invalidate();
    }
  };
  const onNotionSave = async () => {
    setNotionMsg("Saving…");
    const r = await saveNotionSettings({ data: notion });
    if (!r.ok) {
      setNotionMsg(r.error ?? "Save failed");
      return;
    }
    setNotion((f) => ({ ...f, token: "" }));
    setNotionMsg("Saved. Syncing…");
    const sync = await syncNotionNow();
    setNotionMsg(sync.ok ? `Synced ${sync.clients} clients.` : `Sync failed: ${sync.error}`);
    await router.invalidate();
  };
  const onNotionSync = async () => {
    setNotionMsg("Syncing…");
    const r = await syncNotionNow();
    setNotionMsg(r.ok ? `Synced ${r.clients} clients.` : `Sync failed: ${r.error}`);
    await router.invalidate();
  };
  const onChatSave = async () => {
    setChatMsg("Saving…");
    await saveChatSettings({ data: chat });
    setChat((f) => ({ ...f, token: "" }));
    setChatMsg("Saved.");
    await router.invalidate();
  };
  const onTelegramSave = async () => {
    setTelegramMsg("Saving…");
    const r = await saveTelegramSettings({ data: telegram });
    if (!r.ok) {
      setTelegramMsg(r.error ?? "Save failed");
      return;
    }
    setTelegram((f) => ({ ...f, token: "" }));
    setTelegramMsg("Saved.");
    await router.invalidate();
  };
  const onTelegramVerify = async () => {
    setTelegramMsg("Checking…");
    const r = await verifyTelegram();
    setTelegramMsg(
      r.ok
        ? `Reaches ${r.title ?? "this chat"}${r.type ? ` (${r.type})` : ""}.`
        : `Cannot reach that chat: ${r.error}`,
    );
  };
  const onTelegramTest = async () => {
    setTelegramMsg("Sending…");
    const r = await sendTestAlert();
    setTelegramMsg(r.ok ? "Test message sent." : `Failed: ${r.error}`);
  };

  return (
    <div className="p-6 md:p-8 space-y-6 max-w-3xl">
      <PageHeader title="Settings" description="Meta connections, integrations and sync status." />

      <section className="rounded-xl border border-border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="size-9 rounded-md bg-primary/10 grid place-items-center">
            <Bot className="size-4 text-primary" />
          </div>
          <h3 className="text-sm font-semibold flex-1">Assistant · Claude</h3>
          {s.chat.configured && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
              <CheckCircle2 className="size-3.5" /> Key set
            </span>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Powers the natural-language chat on the home page. The model only orchestrates; all
          figures come from your synced data.
        </p>
        <Input
          label={`Anthropic API key ${s.chat.configured ? "(set — leave blank to keep)" : ""}`}
          type="password"
          value={chat.token}
          onChange={(v) => setChat({ ...chat, token: v })}
        />
        <div className="grid grid-cols-2 gap-4">
          <Select
            label="Model"
            value={chat.model}
            options={[...CHAT_MODELS]}
            onChange={(v) => setChat({ ...chat, model: v })}
          />
          <Select
            label="Reasoning effort"
            value={chat.effort}
            options={[...CHAT_EFFORTS]}
            onChange={(v) => setChat({ ...chat, effort: v })}
          />
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button
            onClick={onChatSave}
            className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-xs font-medium"
          >
            Save
          </button>
          <span className="text-xs text-muted-foreground">
            {chatMsg ?? "Higher effort = deeper reasoning but slower/costlier."}
          </span>
        </div>
      </section>

      <MetaConnections connections={s.connections} />

      <section className="rounded-xl border border-border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="size-9 rounded-md bg-primary/10 grid place-items-center">
            <RefreshCw className="size-4 text-primary" />
          </div>
          <h3 className="text-sm font-semibold flex-1">Sync status</h3>
          {s.syncRunning && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
              <RefreshCw className="size-3.5 animate-spin" /> Syncing…
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-4 text-xs">
          <Field label="Accounts tracked" value={s.sync ? String(s.sync.accounts) : "—"} />
          <Field label="Last insights sync" value={s.sync?.lastInsightsSync ?? "never"} />
          <Field label="Accounts in error" value={s.sync ? String(s.sync.errors) : "—"} />
          <Field label="Meta connections" value={String(s.connections.length)} />
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button
            onClick={onSyncNow}
            disabled={syncing || s.syncRunning}
            className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-xs font-medium disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`size-3.5 ${syncing || s.syncRunning ? "animate-spin" : ""}`} />
            {s.syncRunning ? "Syncing…" : "Sync now"}
          </button>
          <span className="text-xs text-muted-foreground">
            {syncMsg ?? "Pull the latest data from Meta now (runs in the background; ~minutes)."}
          </span>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="size-9 rounded-md bg-primary/10 grid place-items-center">
            <Activity className="size-4 text-primary" />
          </div>
          <h3 className="text-sm font-semibold flex-1">Sync health</h3>
          {s.health.rateLimitedLastHour > 0 ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-500">
              <AlertTriangle className="size-3.5" /> {s.health.rateLimitedLastHour} rate-limit
              {s.health.rateLimitedLastHour === 1 ? "" : "s"} / hr
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
              <CheckCircle2 className="size-3.5" /> no recent throttling
            </span>
          )}
        </div>

        {s.health.accountErrors.length > 0 && (
          <div className="space-y-1">
            <div className="text-[11px] font-medium uppercase text-muted-foreground">
              Accounts in error ({s.health.accountErrors.length})
            </div>
            <div className="max-h-32 overflow-auto rounded-md border border-border divide-y divide-border">
              {s.health.accountErrors.map((a) => (
                <div key={a.accountId} className="flex items-start gap-2 px-3 py-1.5 text-[11px]">
                  <span className="font-mono shrink-0">{a.accountId}</span>
                  <span className="truncate text-muted-foreground">{a.error}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="space-y-1">
          <div className="text-[11px] font-medium uppercase text-muted-foreground">
            Recent API events
          </div>
          {s.health.events.length === 0 ? (
            <p className="text-xs text-muted-foreground">No rate-limit or error events recorded.</p>
          ) : (
            <div className="max-h-64 overflow-auto rounded-md border border-border divide-y divide-border">
              {s.health.events.map((e, i) => (
                <div
                  key={`${e.at}-${i}`}
                  className="flex items-center gap-2 px-3 py-1.5 text-[11px]"
                >
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 font-medium ${
                      e.kind === "rate_limit"
                        ? "bg-amber-500/10 text-amber-500"
                        : "bg-destructive/10 text-destructive"
                    }`}
                  >
                    {e.kind === "rate_limit" ? (e.code === 0 ? "throttle" : `#${e.code}`) : "error"}
                  </span>
                  {e.accountId && <span className="shrink-0 font-mono">{e.accountId}</span>}
                  <span className="flex-1 truncate text-muted-foreground">{e.message}</span>
                  {e.pressure ? (
                    <span className="shrink-0 text-muted-foreground">{e.pressure}%</span>
                  ) : null}
                  {e.retryAfterMin ? (
                    <span className="shrink-0 text-amber-500">~{e.retryAfterMin}m</span>
                  ) : null}
                  <span className="shrink-0 text-muted-foreground/60">
                    {new Date(e.at).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="size-9 rounded-md bg-primary/10 grid place-items-center">
            <Database className="size-4 text-primary" />
          </div>
          <h3 className="text-sm font-semibold flex-1">Notion · Client board</h3>
          {s.notion.configured && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
              <CheckCircle2 className="size-3.5" /> {s.notion.clients} clients
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Input
            label={`Integration token ${s.notion.configured ? "(set — leave blank to keep)" : ""}`}
            type="password"
            value={notion.token}
            onChange={(v) => setNotion({ ...notion, token: v })}
          />
          <Input
            label="Board URL or database ID"
            value={notion.board}
            onChange={(v) => setNotion({ ...notion, board: v })}
          />
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button
            onClick={onNotionSave}
            className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-xs font-medium"
          >
            Save & sync
          </button>
          <button
            onClick={onNotionSync}
            disabled={!s.notion.configured}
            className="h-9 px-4 rounded-md border border-border text-xs font-medium disabled:opacity-50"
          >
            Sync now
          </button>
          <span className="text-xs text-muted-foreground">
            {notionMsg ?? (s.notion.lastSync ? `Last sync: ${s.notion.lastSync}` : "")}
          </span>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="size-9 rounded-md bg-primary/10 grid place-items-center">
            <Send className="size-4 text-primary" />
          </div>
          <h3 className="text-sm font-semibold flex-1">Telegram · Alert delivery</h3>
          {s.telegram.configured && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
              <CheckCircle2 className="size-3.5" /> Configured
            </span>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Exception-driven alerts only — spend collapse, low prepaid funds, unassigned spend. The
          chat id is the numeric channel id, not a <code>t.me/+…</code> invite link: add the bot to
          the channel as an admin first, then verify below.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            label={`Bot token ${s.telegram.configured ? "(set — leave blank to keep)" : ""}`}
            type="password"
            value={telegram.token}
            onChange={(v) => setTelegram({ ...telegram, token: v })}
          />
          <Input
            label="Alert chat id"
            value={telegram.chatId}
            onChange={(v) => setTelegram({ ...telegram, chatId: v })}
          />
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button
            onClick={onTelegramSave}
            className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-xs font-medium"
          >
            Save
          </button>
          <button
            onClick={onTelegramVerify}
            disabled={!s.telegram.configured}
            className="h-9 px-4 rounded-md border border-border text-xs font-medium disabled:opacity-50"
          >
            Verify chat
          </button>
          <button
            onClick={onTelegramTest}
            disabled={!s.telegram.configured}
            className="h-9 px-4 rounded-md border border-border text-xs font-medium disabled:opacity-50"
          >
            Send test message
          </button>
          {telegramMsg && <span className="text-xs text-muted-foreground">{telegramMsg}</span>}
        </div>
      </section>
      <MediaBuyerPanel />

      <section className="rounded-xl border border-destructive/40 bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="size-9 rounded-md bg-destructive/10 grid place-items-center">
            <Trash2 className="size-4 text-destructive" />
          </div>
          <div className="flex-1">
            <h3 className="text-sm font-semibold">Reset synced data</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Deletes all ad accounts, campaigns, and stats, then re-downloads everything (90-day
              backfill) with the saved credentials. Credentials are kept.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={onReset}
            disabled={resetting || s.syncRunning}
            className="h-9 px-4 rounded-md bg-destructive text-destructive-foreground text-xs font-medium disabled:opacity-50"
          >
            {resetting ? "Wiping…" : "Reset & resync"}
          </button>
          {resetMsg && <span className="text-xs text-muted-foreground">{resetMsg}</span>}
        </div>
      </section>
    </div>
  );
}

function Input({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
}) {
  return (
    <label className="block">
      <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
        {label}
      </span>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 w-full h-9 rounded-md border border-border bg-background px-3 text-xs font-mono"
      />
    </label>
  );
}
function Select({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  return (
    <label className="block">
      <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
        {label}
      </span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 w-full h-9 rounded-md border border-border bg-background px-3 text-xs font-mono"
      >
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );
}
function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
        {label}
      </div>
      <div className="font-mono mt-1 truncate">{value}</div>
    </div>
  );
}

/** The add/edit form. Secrets are write-only: blank on an edit keeps the stored value. */
type ConnectionForm = ConnectionInput & { appSecret: string; token: string; apiVersion: string };

const NEW_CONNECTION: ConnectionForm = {
  label: "",
  bmId: "",
  appId: "",
  appSecret: "",
  token: "",
  apiVersion: "",
  accountIds: "",
  enabled: true,
};

/** Every Business Manager is its own Meta connection — own app, secret and system-user token — so
 *  one BM's dead token stops only that BM's accounts. */
function MetaConnections({ connections }: { connections: MetaConnectionView[] }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<ConnectionForm | null>(null);
  const [formMsg, setFormMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [rowMsg, setRowMsg] = useState<Record<string, string>>({});

  // Saves and tests change each connection's health, which the sidebar badge polls separately.
  const refresh = async () => {
    await router.invalidate();
    await queryClient.invalidateQueries({ queryKey: ["meta-health"] });
  };
  const say = (id: string, msg: string) => setRowMsg((m) => ({ ...m, [id]: msg }));

  const onEdit = (c: MetaConnectionView) => {
    setFormMsg(null);
    setForm({
      id: c.id,
      label: c.label,
      bmId: c.bmId,
      appId: c.appId,
      appSecret: "",
      token: "",
      apiVersion: c.apiVersion,
      accountIds: c.accountIds.join(", "),
      enabled: c.enabled,
    });
  };
  const onSave = async () => {
    if (!form) return;
    setSaving(true);
    setFormMsg(null);
    try {
      const r = await saveMetaConnection({
        data: {
          ...form,
          appSecret: form.appSecret || undefined,
          token: form.token || undefined,
          apiVersion: form.apiVersion || undefined,
        },
      });
      if (!r.ok) {
        setFormMsg(r.error);
        return;
      }
      setForm(null);
      await refresh();
    } catch (e) {
      setFormMsg(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };
  const onTest = async (c: MetaConnectionView) => {
    say(c.id, "Testing…");
    try {
      const r = await testMetaConnection({ data: { id: c.id } });
      say(
        c.id,
        r.ok
          ? `Valid · ${r.accountsVisible} ad account${r.accountsVisible === 1 ? "" : "s"} visible · ${r.scopes.join(", ") || "no scopes"}`
          : r.error,
      );
    } catch (e) {
      say(c.id, `Test failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    await refresh();
  };
  const onToggle = async (c: MetaConnectionView) => {
    say(c.id, c.enabled ? "Pausing…" : "Resuming…");
    const r = await saveMetaConnection({
      data: {
        id: c.id,
        label: c.label,
        bmId: c.bmId,
        appId: c.appId,
        apiVersion: c.apiVersion,
        accountIds: c.accountIds.join(", "),
        enabled: !c.enabled,
      },
    });
    say(c.id, r.ok ? (c.enabled ? "Paused." : "Resumed.") : r.error);
    await refresh();
  };
  const onRemove = async (c: MetaConnectionView) => {
    if (
      !window.confirm(
        `Remove the Meta connection "${c.label}" (BM ${c.bmId})?\n\nIts ${c.accounts} ad account${c.accounts === 1 ? "" : "s"} keep all their history but stop refreshing until another connection's token can read them.`,
      )
    )
      return;
    const r = await deleteMetaConnection({ data: { id: c.id } });
    if (!r.ok) {
      say(c.id, r.error);
      return;
    }
    if (form?.id === c.id) setForm(null);
    await refresh();
  };

  const editing = connections.find((c) => c.id === form?.id);
  const kept = editing ? " · already set — blank keeps it" : "";

  return (
    <section className="rounded-xl border border-border bg-card p-6 space-y-4">
      <div className="flex items-center gap-3">
        <div className="size-9 rounded-md bg-primary/10 grid place-items-center">
          <KeyRound className="size-4 text-primary" />
        </div>
        <h3 className="text-sm font-semibold flex-1">Meta connections</h3>
        {!form && (
          <button
            onClick={() => {
              setFormMsg(null);
              setForm(NEW_CONNECTION);
            }}
            className="h-8 px-3 rounded-md border border-border text-xs font-medium inline-flex items-center gap-1.5"
          >
            <Plus className="size-3.5" /> Add Business Manager
          </button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        One connection per Business Manager. Each BM needs its own system user and its own Meta app;
        assign the BM's ad accounts to that system user. A failing connection stops only its own
        accounts — the others keep refreshing.
      </p>

      {connections.length === 0 ? (
        <p className="text-xs text-destructive">
          No Meta connection configured — add one to start syncing.
        </p>
      ) : (
        <div className="rounded-md border border-border divide-y divide-border">
          {connections.map((c) => (
            <div key={c.id} className="px-3 py-2.5 space-y-1.5 text-[11px]">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium truncate">{c.label}</span>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 font-medium ${c.enabled ? "bg-success/10 text-success" : "bg-muted text-muted-foreground"}`}
                >
                  {c.enabled ? "enabled" : "paused"}
                </span>
                <span className="ml-auto shrink-0 text-muted-foreground">
                  {c.accounts} account{c.accounts === 1 ? "" : "s"}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground">
                <span className="font-mono">BM {c.bmId}</span>
                <span className="font-mono">App {c.appId}</span>
                <span
                  className={`inline-flex items-center gap-1 font-medium ${c.tokenValid === true ? "text-success" : c.tokenValid === false ? "text-destructive" : ""}`}
                  title={c.note ?? undefined}
                >
                  {c.tokenValid === true ? (
                    <CheckCircle2 className="size-3" />
                  ) : c.tokenValid === false ? (
                    <XCircle className="size-3" />
                  ) : null}
                  {c.tokenValid === true
                    ? "Valid"
                    : c.tokenValid === false
                      ? "Invalid"
                      : "Never checked"}
                  {c.checkedAt && (
                    <span className="font-normal text-muted-foreground">
                      · {fmtRelTime(c.checkedAt)}
                    </span>
                  )}
                </span>
                <span className={c.tier === "development" ? "text-amber-500" : ""}>
                  {c.tier === "standard"
                    ? "Standard access"
                    : c.tier === "development"
                      ? "Dev tier"
                      : "Tier unknown"}
                </span>
                {c.syncError ? (
                  <span className="text-destructive truncate" title={c.syncError}>
                    Last pass stopped: {c.syncError}
                  </span>
                ) : (
                  <span>Last pass {c.lastSyncAt ? fmtRelTime(c.lastSyncAt) : "never"}</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  onClick={() => onEdit(c)}
                  className="h-7 px-2.5 rounded-md border border-border text-[11px] font-medium"
                >
                  Edit
                </button>
                <button
                  onClick={() => void onTest(c)}
                  className="h-7 px-2.5 rounded-md border border-border text-[11px] font-medium"
                >
                  Test
                </button>
                <button
                  onClick={() => void onToggle(c)}
                  className="h-7 px-2.5 rounded-md border border-border text-[11px] font-medium"
                >
                  {c.enabled ? "Pause" : "Resume"}
                </button>
                <button
                  onClick={() => void onRemove(c)}
                  className="h-7 px-2.5 rounded-md border border-destructive/40 text-destructive text-[11px] font-medium"
                >
                  Remove
                </button>
                {rowMsg[c.id] && <span className="text-muted-foreground">{rowMsg[c.id]}</span>}
              </div>
            </div>
          ))}
        </div>
      )}

      {form && (
        <div className="rounded-md border border-border p-4 space-y-4">
          <div className="text-xs font-semibold">
            {editing ? `Edit ${editing.label}` : "Add Business Manager"}
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Input
              label="Name"
              value={form.label}
              onChange={(v) => setForm({ ...form, label: v })}
            />
            <Input
              label="Business Manager ID"
              value={form.bmId}
              onChange={(v) => setForm({ ...form, bmId: v })}
            />
            <Input
              label="App ID"
              value={form.appId}
              onChange={(v) => setForm({ ...form, appId: v })}
            />
            <Input
              label={`App secret${kept}`}
              type="password"
              value={form.appSecret}
              onChange={(v) => setForm({ ...form, appSecret: v })}
            />
            <Input
              label={`System-user token${kept}`}
              type="password"
              value={form.token}
              onChange={(v) => setForm({ ...form, token: v })}
            />
            <Input
              label="API version"
              value={form.apiVersion}
              placeholder="v25.0"
              onChange={(v) => setForm({ ...form, apiVersion: v })}
            />
            <div className="col-span-2">
              <Input
                label="Ad account IDs (optional allowlist, comma-separated; blank = all assigned)"
                value={form.accountIds}
                onChange={(v) => setForm({ ...form, accountIds: v })}
              />
            </div>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={() => void onSave()}
              disabled={saving}
              className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-xs font-medium disabled:opacity-50"
            >
              {saving ? "Saving…" : editing ? "Save changes" : "Add connection"}
            </button>
            <button
              onClick={() => setForm(null)}
              disabled={saving}
              className="h-9 px-4 rounded-md border border-border text-xs font-medium disabled:opacity-50"
            >
              Cancel
            </button>
            {formMsg && <span className="text-xs text-destructive">{formMsg}</span>}
          </div>
        </div>
      )}
    </section>
  );
}
