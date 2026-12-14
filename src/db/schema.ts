import {
  bigserial,
  pgTable,
  text,
  bigint,
  integer,
  doublePrecision,
  timestamp,
  jsonb,
  date,
  boolean,
  primaryKey,
  index,
  serial,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { CheckinStatus, PromptState } from "@/lib/checkin";

/**
 * Every money column in this database is USD — see `src/lib/fx.ts`. `currency` is the account's
 * Meta BILLING currency (what Meta reports, and what each figure was converted from), not the unit
 * of any stored amount. `amount_spent`, `balance` and `spend_cap` are USD cents; `raw` keeps Meta's
 * own figures in the billing currency's minor units.
 */
export const accounts = pgTable("accounts", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  currency: text("currency").notNull().default("USD"),
  status: text("status"),
  effectiveStatus: text("effective_status"),
  amountSpent: bigint("amount_spent", { mode: "number" }),
  balance: bigint("balance", { mode: "number" }),
  spendCap: bigint("spend_cap", { mode: "number" }),
  timezoneName: text("timezone_name"),
  disableReason: integer("disable_reason"),
  businessId: text("business_id"),
  businessName: text("business_name"),
  // The `meta_connections` row whose token reads this account (see `resolveOwners`). No FK, like
  // the rest of the synced tables: deleting a connection nulls it explicitly instead.
  connectionId: text("connection_id"),
  createdTime: timestamp("created_time", { withTimezone: true }),
  raw: jsonb("raw"),
  // Who maintains this account's rows. 'meta' for every account, CSV-imported ones included: an
  // imported account is identified by its uploads in `import_batches`, not by this column.
  source: text("source").notNull().default("meta"),
  syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
});

// Budget and bid columns here and on `ad_sets` / `ads` are USD cents (`src/lib/fx.ts`); `raw` keeps
// Meta's figures in the account currency.
export const campaigns = pgTable("campaigns", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  name: text("name").notNull(),
  status: text("status"),
  effectiveStatus: text("effective_status"),
  objective: text("objective"),
  dailyBudget: bigint("daily_budget", { mode: "number" }),
  lifetimeBudget: bigint("lifetime_budget", { mode: "number" }),
  budgetRemaining: bigint("budget_remaining", { mode: "number" }),
  bidStrategy: text("bid_strategy"),
  buyingType: text("buying_type"),
  startTime: timestamp("start_time", { withTimezone: true }),
  stopTime: timestamp("stop_time", { withTimezone: true }),
  createdTime: timestamp("created_time", { withTimezone: true }),
  updatedTime: timestamp("updated_time", { withTimezone: true }),
  specialAdCategories: jsonb("special_ad_categories"),
  promotedObject: jsonb("promoted_object"),
  raw: jsonb("raw"),
  syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
});

export const adSets = pgTable("ad_sets", {
  id: text("id").primaryKey(),
  campaignId: text("campaign_id").notNull(),
  accountId: text("account_id").notNull(),
  name: text("name").notNull(),
  status: text("status"),
  effectiveStatus: text("effective_status"),
  optimizationGoal: text("optimization_goal"),
  billingEvent: text("billing_event"),
  bidAmount: bigint("bid_amount", { mode: "number" }),
  bidStrategy: text("bid_strategy"),
  dailyBudget: bigint("daily_budget", { mode: "number" }),
  lifetimeBudget: bigint("lifetime_budget", { mode: "number" }),
  budgetRemaining: bigint("budget_remaining", { mode: "number" }),
  startTime: timestamp("start_time", { withTimezone: true }),
  endTime: timestamp("end_time", { withTimezone: true }),
  createdTime: timestamp("created_time", { withTimezone: true }),
  updatedTime: timestamp("updated_time", { withTimezone: true }),
  destinationType: text("destination_type"),
  promotedObject: jsonb("promoted_object"),
  targeting: jsonb("targeting"),
  attributionSpec: jsonb("attribution_spec"),
  raw: jsonb("raw"),
  syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
});

export const ads = pgTable("ads", {
  id: text("id").primaryKey(),
  adSetId: text("ad_set_id").notNull(),
  accountId: text("account_id").notNull(),
  name: text("name").notNull(),
  status: text("status"),
  effectiveStatus: text("effective_status"),
  creativeId: text("creative_id"),
  bidAmount: bigint("bid_amount", { mode: "number" }),
  createdTime: timestamp("created_time", { withTimezone: true }),
  updatedTime: timestamp("updated_time", { withTimezone: true }),
  trackingSpecs: jsonb("tracking_specs"),
  conversionSpecs: jsonb("conversion_specs"),
  previewShareableLink: text("preview_shareable_link"),
  raw: jsonb("raw"),
  syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
});

export const adCreatives = pgTable("ad_creatives", {
  id: text("id").primaryKey(),
  name: text("name"),
  thumbnailUrl: text("thumbnail_url"),
  title: text("title"),
  body: text("body"),
  callToActionType: text("call_to_action_type"),
  linkUrl: text("link_url"),
  videoId: text("video_id"),
  imageHash: text("image_hash"),
  imageUrl: text("image_url"),
  objectType: text("object_type"),
  effectiveObjectStoryId: text("effective_object_story_id"),
  instagramPermalinkUrl: text("instagram_permalink_url"),
  objectStorySpec: jsonb("object_story_spec"),
  assetFeedSpec: jsonb("asset_feed_spec"),
  raw: jsonb("raw"),
  syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insightsDaily = pgTable(
  "insights_daily",
  {
    level: text("level").notNull(),
    entityId: text("entity_id").notNull(),
    date: date("date").notNull(),
    accountId: text("account_id").notNull(),
    spend: doublePrecision("spend").notNull().default(0),
    impressions: bigint("impressions", { mode: "number" }).notNull().default(0),
    reach: bigint("reach", { mode: "number" }).notNull().default(0),
    clicks: bigint("clicks", { mode: "number" }).notNull().default(0),
    inlineLinkClicks: bigint("inline_link_clicks", { mode: "number" }).notNull().default(0),
    ctr: doublePrecision("ctr").notNull().default(0),
    cpc: doublePrecision("cpc").notNull().default(0),
    cpm: doublePrecision("cpm").notNull().default(0),
    conversions: doublePrecision("conversions").notNull().default(0),
    conversionValues: doublePrecision("conversion_values").notNull().default(0),
    purchaseRoas: doublePrecision("purchase_roas").notNull().default(0),
    actions: jsonb("actions"),
    actionValues: jsonb("action_values"),
    actionsByWindow: jsonb("actions_by_window"), // conversions split by attribution window (1d/7d/28d view/click)
    actionValuesByWindow: jsonb("action_values_by_window"),
    raw: jsonb("raw"),
    frequency: doublePrecision("frequency"),
    qualityRanking: text("quality_ranking"),
    engagementRateRanking: text("engagement_rate_ranking"),
    conversionRateRanking: text("conversion_rate_ranking"),
    estimatedAdRecallRate: doublePrecision("estimated_ad_recall_rate"),
    uniqueClicks: bigint("unique_clicks", { mode: "number" }),
    uniqueCtr: doublePrecision("unique_ctr"),
    inlinePostEngagement: bigint("inline_post_engagement", { mode: "number" }),
    fullViewImpressions: bigint("full_view_impressions", { mode: "number" }),
    fullViewReach: bigint("full_view_reach", { mode: "number" }),
    // What the money in this row was converted from: the account's billing currency, the USD per
    // unit applied, and Meta's own spend before conversion. Every other original figure is the
    // stored one divided by `fx_rate`. Null only on rows written before the conversion existed.
    sourceCurrency: text("source_currency"),
    fxRate: doublePrecision("fx_rate"),
    spendLocal: doublePrecision("spend_local"),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.level, t.entityId, t.date] }),
    index("insights_daily_level_date_idx").on(t.level, t.date),
    index("insights_daily_account_date_idx").on(t.accountId, t.date),
  ],
);

export const insightsBreakdownDaily = pgTable(
  "insights_breakdown_daily",
  {
    level: text("level").notNull(),
    entityId: text("entity_id").notNull(),
    date: date("date").notNull(),
    accountId: text("account_id").notNull(),
    breakdownType: text("breakdown_type").notNull(),
    breakdownValue: text("breakdown_value").notNull(),
    spend: doublePrecision("spend").notNull().default(0),
    impressions: bigint("impressions", { mode: "number" }).notNull().default(0),
    clicks: bigint("clicks", { mode: "number" }).notNull().default(0),
    conversions: doublePrecision("conversions").notNull().default(0),
    conversionValues: doublePrecision("conversion_values").notNull().default(0),
    reach: bigint("reach", { mode: "number" }).notNull().default(0),
    dims: jsonb("dims"),
    raw: jsonb("raw"),
    // As on `insights_daily`.
    sourceCurrency: text("source_currency"),
    fxRate: doublePrecision("fx_rate"),
    spendLocal: doublePrecision("spend_local"),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      columns: [t.level, t.entityId, t.date, t.breakdownType, t.breakdownValue],
    }),
    index("insights_breakdown_daily_date_idx").on(t.date),
    index("insights_breakdown_daily_account_date_idx").on(t.accountId, t.date),
  ],
);

/**
 * One accepted CSV upload for an imported account. An account with at least one batch IS an
 * imported account (`getImportedAccountIds` in src/sync/state.ts): the sync never calls Meta for it,
 * and alerts and delivery-health checks skip it. The upload is authoritative for its whole date
 * range: committing it replaces every insight row of that account dated `date_from..date_to`, at
 * every level. The rows themselves live in the ordinary synced tables.
 */
export const importBatches = pgTable(
  "import_batches",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    fileName: text("file_name"),
    fileSha256: text("file_sha256").notNull(),
    dateFrom: date("date_from").notNull(),
    dateTo: date("date_to").notNull(),
    // Insight rows written per level, e.g. {"account": 14, "campaign": 28, "adset": 28, "ad": 56}.
    rowsByLevel: jsonb("rows_by_level").notNull(),
    spend: doublePrecision("spend").notNull(),
    // The upload's own currency and spend total in it; `spend` is the USD it was stored as.
    currency: text("currency"),
    spendLocal: doublePrecision("spend_local"),
    uploadedBy: text("uploaded_by").notNull(),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("import_batches_account_idx").on(t.accountId, t.uploadedAt)],
);

/**
 * USD per one unit of `currency` for each calendar day (`src/lib/fx.ts`). A weekend or holiday
 * carries the last published rate, named in `rate_date`. Only settled days are stored: a day whose
 * rate a later publication could still replace is resolved in memory and fetched again.
 */
export const fxRates = pgTable(
  "fx_rates",
  {
    currency: text("currency").notNull(),
    date: date("date").notNull(),
    usdPerUnit: doublePrecision("usd_per_unit").notNull(),
    rateDate: date("rate_date").notNull(),
    source: text("source").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.currency, t.date] })],
);

export const syncState = pgTable("sync_state", {
  accountId: text("account_id").primaryKey(),
  lastStructureSync: timestamp("last_structure_sync", { withTimezone: true }),
  lastInsightsSync: timestamp("last_insights_sync", { withTimezone: true }),
  status: text("status").notNull().default("idle"),
  lastError: text("last_error"),
});

// Resumable backfill progress per (account, dataset, e.g. "insights:ad" / "breakdown:account:country").
// `backfilledThrough` = the oldest date a dataset is complete back to (a job resumes from there);
// `cursor` holds an opaque resume token (e.g. an async report_run_id) when a pull spans runs.
export const syncCheckpoints = pgTable(
  "sync_checkpoints",
  {
    accountId: text("account_id").notNull(),
    dataset: text("dataset").notNull(),
    backfilledThrough: date("backfilled_through"),
    cursor: text("cursor"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.dataset] })],
);

/**
 * Meta ids the sync must never store — see `src/sync/exclusions.ts` for the whole mechanism.
 *
 * Ids only, never names: the point of an exclusion is that the excluded campaign's name does not
 * live in this database, so there is nothing here to read it back off. `reason` records how an id
 * got here ("purge" from the sweep, "name" from an ingest filter) purely so an operator can tell a
 * deliberate seed from something the pattern caught later.
 */
export const syncExclusions = pgTable("sync_exclusions", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(), // "campaign" | "adset" | "ad" | "account"
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One row per Business Manager the sync reads: that BM's system-user token, minted against that BM's
 * own Meta app. Replaces the Meta half of the `meta_credentials` singleton and the `token_health`
 * singleton.
 *
 * WHY one token per BM rather than one hub token every BM shares its accounts into: risk isolation.
 * Partner-sharing every BM into one hub links them all in Meta's graph and makes the hub a single
 * point of failure — a hub ban stops every account at once. Here a dead BM costs only its own
 * accounts. `app_id` is unique for the same reason: one app shared across BMs would link them again,
 * and Meta rate-limits per app, so a shared app would also make the BMs throttle each other.
 *
 * The health columns are this connection's, written by the sync cycle and by "Test":
 *   `checked_at`/`is_valid`/`scopes`/`note` — the last `debug_token` result;
 *   `tier` — the last `ads_api_access_tier` seen on this app's BUC headers (sizes its pacing);
 *   `synced_at`/`sync_error` — the last refresh pass over this connection's accounts. `sync_error`
 *   is null after a pass that finished, the reason after one that stopped early.
 *
 * Prod migration — PHASE 1, additive, safe while the old sync still runs (this repo applies DDL by
 * hand — there is no drizzle migration folder; do NOT `drizzle-kit push` prod before phase 2):
 *
 *   CREATE TABLE IF NOT EXISTS meta_connections (
 *     id text PRIMARY KEY, label text NOT NULL, bm_id text NOT NULL UNIQUE,
 *     app_id text NOT NULL UNIQUE, app_secret_enc text NOT NULL, token_enc text NOT NULL,
 *     api_version text NOT NULL DEFAULT 'v25.0', account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
 *     enabled boolean NOT NULL DEFAULT true,
 *     checked_at timestamptz, is_valid boolean, scopes jsonb, note text, tier text,
 *     synced_at timestamptz, sync_error text,
 *     created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
 *   );
 *   ALTER TABLE accounts ADD COLUMN IF NOT EXISTS connection_id text;
 *   -- Carry the existing singleton over as the first connection, health and all. The encrypted
 *   -- values copy verbatim: same APP_ENCRYPTION_KEY. A row with no app secret is skipped — set it
 *   -- up in Settings instead, since every connection now signs its calls.
 *   INSERT INTO meta_connections (id, label, bm_id, app_id, app_secret_enc, token_enc, api_version,
 *                                 account_ids, checked_at, is_valid, scopes, note, tier)
 *   SELECT 'primary', 'DOT', c.business_id, c.app_id, c.app_secret_enc, c.system_user_token_enc,
 *          coalesce(c.api_version, 'v25.0'), coalesce(c.account_ids, '[]'::jsonb),
 *          t.checked_at, t.is_valid, t.scopes, t.note, t.tier
 *   FROM meta_credentials c LEFT JOIN token_health t ON t.id = 'singleton'
 *   WHERE c.id = 'singleton' AND c.system_user_token_enc IS NOT NULL
 *     AND c.app_secret_enc IS NOT NULL AND c.business_id <> '' AND c.app_id <> ''
 *   ON CONFLICT DO NOTHING;
 *   -- CSV-imported accounts (an upload in import_batches) stay unassigned: no token can read them.
 *   UPDATE accounts SET connection_id = 'primary'
 *   WHERE connection_id IS NULL AND EXISTS (SELECT 1 FROM meta_connections WHERE id = 'primary')
 *     AND id NOT IN (SELECT account_id FROM import_batches);
 *
 * PHASE 2, only once the code reading `meta_connections` is the code deployed (the old sync reads
 * the columns this drops):
 *
 *   ALTER TABLE meta_credentials DROP COLUMN IF EXISTS app_id, DROP COLUMN IF EXISTS app_secret_enc,
 *     DROP COLUMN IF EXISTS system_user_token_enc, DROP COLUMN IF EXISTS business_id,
 *     DROP COLUMN IF EXISTS account_ids, DROP COLUMN IF EXISTS api_version;
 *   DROP TABLE IF EXISTS token_health;
 */
export const metaConnections = pgTable("meta_connections", {
  id: text("id").primaryKey(), // crypto.randomUUID() at the insert site; 'primary' for the migrated row
  label: text("label").notNull(),
  bmId: text("bm_id").notNull().unique(),
  appId: text("app_id").notNull().unique(),
  appSecretEnc: text("app_secret_enc").notNull(),
  tokenEnc: text("token_enc").notNull(),
  apiVersion: text("api_version").notNull().default("v25.0"),
  // Allowlist within what the token can see; empty = every account assigned to the system user.
  accountIds: jsonb("account_ids").$type<string[]>().notNull().default([]),
  enabled: boolean("enabled").notNull().default(true),
  checkedAt: timestamp("checked_at", { withTimezone: true }),
  isValid: boolean("is_valid"),
  scopes: jsonb("scopes").$type<string[]>(),
  note: text("note"),
  tier: text("tier"), // last observed ads_api_access_tier ("standard_access" | "development_access")
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  syncError: text("sync_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Per-service background-sync health (e.g. the Notion client-board sync) so a silent failure surfaces
// in the UI instead of only in server logs. One row per service, upserted on each attempt.
export const serviceHealth = pgTable("service_health", {
  service: text("service").primaryKey(), // e.g. "notion"
  ok: boolean("ok").notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
  note: text("note"),
});

export const metaCredentials = pgTable("meta_credentials", {
  id: text("id").primaryKey().default("singleton"),
  notionTokenEnc: text("notion_token_enc"),
  notionDbId: text("notion_db_id"),
  anthropicTokenEnc: text("anthropic_token_enc"),
  // The stored value wins over `DEFAULT_CHAT_MODEL`, and a column default only applies to inserts,
  // so moving the live model takes an UPDATE. Idempotent prod migration (this repo applies DDL by
  // hand — there is no drizzle migration folder):
  //
  //   ALTER TABLE meta_credentials ALTER COLUMN chat_model SET DEFAULT 'claude-opus-5';
  //   UPDATE meta_credentials SET chat_model = 'claude-opus-5'
  //     WHERE chat_model IN ('claude-opus-4-8', 'claude-opus-4-7');
  chatModel: text("chat_model").default("claude-opus-5"),
  chatEffort: text("chat_effort").default("xhigh"),
  // Telegram alert delivery. The token is encrypted like every other secret here; the chat id is
  // not a secret (it is visible to anyone in the channel) so it stays readable for the settings UI.
  telegramTokenEnc: text("telegram_token_enc"),
  telegramChatId: text("telegram_chat_id"),
  // Where the daily performance report goes, when that is NOT the alert channel. Alerts are an ops
  // signal for a small channel; the report is a team-wide digest. Null = fall back to
  // `telegram_chat_id`, so an unconfigured deploy still posts somewhere rather than silently not at all.
  telegramReportChatId: text("telegram_report_chat_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
});

// Client ↔ ad-account mapping sourced from the Notion Campaigns board, grouped into clients by the
// "Client Account" relation to the linked Clients board, with manual UI overrides that survive re-syncs.
// Effective accounts = (notion ∪ manualAdd) − manualRemove.
export const clients = pgTable("clients", {
  id: text("id").primaryKey(), // slug of the normalized client name
  name: text("name").notNull(),
  status: text("status"),
  notionAccountIds: jsonb("notion_account_ids"), // string[] act_ ids from Notion
  notionActiveAccountIds: jsonb("notion_active_account_ids"), // string[] from Notion's "Active Account ID" column only (a subset of notion_account_ids; "Other ad accounts" excluded)
  manualAddIds: jsonb("manual_add_ids"), // string[] act_ ids added in the UI
  manualRemoveIds: jsonb("manual_remove_ids"), // string[] act_ ids removed in the UI
  raw: jsonb("raw"), // contributing Notion rows (page ids, titles)
  budget: doublePrecision("budget"), // current-engagement total $ (Notion "Budget ($)")
  startDate: date("start_date"), // engagement start (Notion "Actual Start Date")
  endDate: date("end_date"), // estimated end (Notion "End Date (Estimated)")
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  // Set when a client drops off the Notion board; the row + its history are retained (this DB is
  // the source of truth for all historical clients). NULL = currently on the board.
  removedAt: timestamp("removed_at", { withTimezone: true }),
});

// App users for Google / email-password auth. New accounts are "pending" until
// an admin approves; the bootstrap-admin email(s) are auto-approved as admins.
export const users = pgTable("users", {
  id: text("id").primaryKey(), // crypto.randomUUID()
  email: text("email").notNull().unique(), // lowercased
  name: text("name"),
  passwordHash: text("password_hash"), // null for Google-only accounts
  role: text("role").notNull().default("member"), // "admin" | "member"
  status: text("status").notNull().default("pending"), // "pending" | "approved" | "rejected"
  googleSub: text("google_sub"), // Google account id, set on first Google login
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
});

// Persisted chat history for the in-app assistant, scoped per user. Deleting a user cascades to their
// conversations, and deleting a conversation cascades to its messages.
export const conversations = pgTable(
  "conversations",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("conversations_user_idx").on(t.userId)],
);

// One row per chat turn message. `payload` carries structured assistant output (e.g. cards) and
// `costUsd` the per-message LLM cost; both are null for user messages.
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: text("role").notNull(), // "user" | "assistant"
    content: text("content").notNull(),
    payload: jsonb("payload"),
    costUsd: doublePrecision("cost_usd"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("chat_messages_conversation_idx").on(t.conversationId)],
);

/**
 * A saved question the assistant re-answers on a schedule and posts to the Telegram report channel.
 *
 * `lastRunDate` is the idempotency claim, matching how `daily_report_runs` works: the worker ticks
 * every 30s, so the sent date has to be recorded before the send or a restart re-posts the answer.
 *
 * Idempotent prod migration (this repo applies DDL by hand — there is no drizzle migration folder):
 *
 *   CREATE TABLE IF NOT EXISTS ask_schedules (
 *     id text PRIMARY KEY,
 *     user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 *     question text NOT NULL,
 *     cadence text NOT NULL DEFAULT 'daily',
 *     weekday integer,
 *     hour integer NOT NULL DEFAULT 9,
 *     minute integer NOT NULL DEFAULT 0,
 *     active boolean NOT NULL DEFAULT true,
 *     last_run_date text,
 *     last_error text,
 *     created_at timestamptz NOT NULL DEFAULT now()
 *   );
 *   CREATE INDEX IF NOT EXISTS ask_schedules_user_idx ON ask_schedules (user_id);
 */
export const askSchedules = pgTable(
  "ask_schedules",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    question: text("question").notNull(),
    cadence: text("cadence").notNull().default("daily"), // "daily" | "weekdays" | "weekly"
    weekday: integer("weekday"), // 1=Mon … 7=Sun; only read when cadence = "weekly"
    hour: integer("hour").notNull().default(9), // Berlin clock, matching every other scheduled job
    minute: integer("minute").notNull().default(0),
    active: boolean("active").notNull().default(true),
    lastRunDate: text("last_run_date"), // YYYY-MM-DD claim; null = never run
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("ask_schedules_user_idx").on(t.userId)],
);

// Admin action trail (approvals, role changes, mapping edits, resets, credential saves).
export const auditLog = pgTable("audit_log", {
  id: text("id").primaryKey(),
  actorEmail: text("actor_email").notNull(),
  action: text("action").notNull(), // e.g. "user.approve", "client.account.add", "sync.reset"
  detail: text("detail").notNull(), // human-readable summary
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Detected anomalies surfaced in-app (and, when configured, pushed to Telegram).
export const alerts = pgTable(
  "alerts",
  {
    id: text("id").primaryKey(), // dedupe key, e.g. `spend_drop:<accountId>:<date>`
    type: text("type").notNull(), // "spend_drop"
    accountId: text("account_id").notNull(),
    accountName: text("account_name"),
    message: text("message").notNull(),
    metric: doublePrecision("metric"), // drop fraction 0..1
    severity: text("severity").notNull().default("warning"), // "warning" | "critical"
    status: text("status").notNull().default("open"), // "open" | "acknowledged"
    date: date("date").notNull(), // the day evaluated
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("alerts_status_created_idx").on(t.status, t.createdAt)],
);

// Per request-key (edge / node type / insights shape) set of fields Meta rejected (#100 nonexisting
// or #10 permission). Persisted so the costly bisection discovery runs once, not every process.
export const metaFieldBlocklist = pgTable("meta_field_blocklist", {
  memoKey: text("memo_key").primaryKey(),
  fields: jsonb("fields").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Generic store for account-level reference objects (custom/saved audiences, pixels, custom
// conversions, image/video/label libraries, automated rules, IG accounts, conversion goals).
// Everything is captured in `raw`; object_type discriminates. New edges need no new table.
export const metaObjects = pgTable(
  "meta_objects",
  {
    objectType: text("object_type").notNull(),
    id: text("id").notNull(),
    accountId: text("account_id").notNull(),
    name: text("name"),
    raw: jsonb("raw"),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.objectType, t.id] }),
    index("meta_objects_account_idx").on(t.accountId, t.objectType),
  ],
);

// Ad-account change history (who changed budgets/status/etc. and when). Activities have no stable
// id, so we synthesize one from time+type+object to dedupe re-pulls of the same event.
export const metaActivities = pgTable(
  "meta_activities",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    eventTime: timestamp("event_time", { withTimezone: true }),
    eventType: text("event_type"),
    objectId: text("object_id"),
    actorName: text("actor_name"),
    raw: jsonb("raw"),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("meta_activities_account_time_idx").on(t.accountId, t.eventTime)],
);

// Notable Meta API events (rate-limit throttles + hard failures) surfaced to admins. Append-only,
// pruned by age; id is a uuid so concurrent inserts never collide.
export const syncEvents = pgTable(
  "sync_events",
  {
    id: text("id").primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    kind: text("kind").notNull(), // "rate_limit" | "error"
    code: integer("code").notNull(), // Meta error code (0 = proactive backoff / unknown)
    accountId: text("account_id"),
    message: text("message").notNull(),
    retryAfterMin: integer("retry_after_min"), // estimated minutes until the throttle lifts
    pressure: integer("pressure"), // peak BUC utilization 0-100 at the time
  },
  (t) => [index("sync_events_at_idx").on(t.at)],
);

/**
 * Manual campaign -> client assignment, overriding both account mapping and name attribution.
 * Deliberately NOT foreign-keyed: the Notion sync re-keys client ids (an account moving between
 * engagements), and a cascade would silently erase the operator's correction. A row pointing at a
 * client that no longer exists is simply ignored.
 */
export const campaignClientOverrides = pgTable("campaign_client_overrides", {
  campaignId: text("campaign_id").primaryKey(),
  clientId: text("client_id").notNull(),
  setBy: text("set_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Admin-forced `Account Status` for one Notion board row, overriding the derived value.
 *
 * Deliberately NOT foreign-keyed, for the same reason as `campaignClientOverrides`: a cascade would
 * silently erase an operator's correction, and a row pointing at a page that no longer exists is
 * simply ignored. Keyed by page id rather than client id because the Notion sync re-keys client ids.
 *
 * `status` must be one of `MACHINE_STATUSES` (`src/lib/delivery-status.ts`). Pinning a human-owned
 * value is just editing Notion, and permitting it here would break the disjoint-set invariant the
 * whole feature rests on. The check lives in the server fn, not the column type.
 */
export const notionStatusOverrides = pgTable("notion_status_overrides", {
  pageId: text("page_id").primaryKey(),
  status: text("status").notNull(),
  setBy: text("set_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Infrastructure registry (Track N).
//
// OPERATOR-OWNED: no sync job writes any `infra_` table. That is the invariant the whole feature
// rests on — it is why an operator's entry can never be silently overwritten — and it is forced by
// the permission ceiling: the system-user token lacks `business_management`, so every BM-level Graph
// edge (owned_ad_accounts, owned_pages, BM-level adspixels, owned_domains, business_users) returns a
// permission error. See docs/superpowers/specs/2026-08-13-infrastructure-monitor-design.md.
//
// These are the only tables here with real foreign keys besides the chat pair, and the reason the
// rest avoid them does not apply: external syncs re-key ids and a cascade would erase an operator's
// correction, but nothing external touches these rows — we own their lifetimes end to end.
// ─────────────────────────────────────────────────────────────────────────────

export const infraProfiles = pgTable("infra_profiles", {
  id: text("id").primaryKey(), // crypto.randomUUID() at the insert site
  name: text("name").notNull(),
  // A SET, not one value: Meta can strip several capabilities at once, and "active but read only" is
  // a real state. Guarded through `parseProfileStatuses` in the server fn.
  statuses: text("statuses").array().notNull().default(["active"]),
  geo: text("geo"),
  browser: text("browser"), // antidetect tool in use. Non-secret.
  notes: text("notes"),
  // Operator's own priority marker, NOT a risk input: `redundancy()` never reads it, so starring a
  // profile can never improve a verdict. It only decides what the risk map leads with.
  isMain: boolean("is_main").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
});

export const infraBusinessManagers = pgTable("infra_business_managers", {
  id: text("id").primaryKey(),
  // Unique: two rows for one Meta BM would silently split its access graph in half.
  bmId: text("bm_id").notNull().unique(),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"), // BmStatus
  type: text("type").notNull().default("non_verified"), // BmType — what the BM is for, not its health
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  notes: text("notes"),
  // See infra_profiles.is_main — display priority only, never an input to the redundancy rule.
  isMain: boolean("is_main").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Operator-owned facts about a registered ad account. Deliberately has NO status column: live status,
 * disable_reason, spend cap and balance are LEFT JOINed from `accounts`, which syncs them hourly. A
 * hand-typed status would contradict the live value on the same screen and be stale within a day.
 *
 * No foreign key to `accounts.id` on purpose — a registry row may exist before the account appears in
 * sync, or outlive its departure from the book. An unmatched row renders a "not in sync" badge.
 */
export const infraAdAccounts = pgTable("infra_ad_accounts", {
  id: text("id").primaryKey(), // act_<digits>, format-checked in the server fn
  label: text("label"), // optional operator alias; the real name comes from `accounts`
  usageState: text("usage_state").notNull().default("in_use"), // AdAccountUsage
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const infraPixels = pgTable("infra_pixels", {
  id: text("id").primaryKey(), // the Meta pixel id
  name: text("name").notNull(),
  // RESTRICT, not CASCADE: a pixel without a root BM is meaningless, so the delete is refused rather
  // than the pixel silently vanishing. This is also what removes the "missing root BM" case entirely.
  rootBmId: text("root_bm_id")
    .notNull()
    .references(() => infraBusinessManagers.id, { onDelete: "restrict" }),
  status: text("status").notNull().default("active"), // PixelStatus
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
});

export const infraPages = pgTable("infra_pages", {
  id: text("id").primaryKey(), // randomUUID — the Meta page id is optional so it cannot be the key
  pageId: text("page_id"),
  pageUrl: text("page_url").notNull(),
  name: text("name").notNull(),
  ownerProfileId: text("owner_profile_id")
    .notNull()
    .references(() => infraProfiles.id, { onDelete: "restrict" }),
  status: text("status").notNull().default("active"), // PageStatus
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
});

// ── Link tables. Membership cascades: removing a profile removes its BM memberships, never the BM.

export const infraProfileBm = pgTable(
  "infra_profile_bm",
  {
    profileId: text("profile_id")
      .notNull()
      .references(() => infraProfiles.id, { onDelete: "cascade" }),
    bmId: text("bm_id")
      .notNull()
      .references(() => infraBusinessManagers.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.profileId, t.bmId] })],
);

export const infraBmAdAccount = pgTable(
  "infra_bm_ad_account",
  {
    bmId: text("bm_id")
      .notNull()
      .references(() => infraBusinessManagers.id, { onDelete: "cascade" }),
    adAccountId: text("ad_account_id")
      .notNull()
      .references(() => infraAdAccounts.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.bmId, t.adAccountId] })],
);

/** Pixel shares only. The root BM lives on `infra_pixels.root_bm_id` and is never also a share. */
export const infraPixelBm = pgTable(
  "infra_pixel_bm",
  {
    pixelId: text("pixel_id")
      .notNull()
      .references(() => infraPixels.id, { onDelete: "cascade" }),
    bmId: text("bm_id")
      .notNull()
      .references(() => infraBusinessManagers.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.pixelId, t.bmId] })],
);

export const infraPageBm = pgTable(
  "infra_page_bm",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => infraPages.id, { onDelete: "cascade" }),
    bmId: text("bm_id")
      .notNull()
      .references(() => infraBusinessManagers.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.bmId] })],
);

/** Additional page access. The owner lives on `infra_pages.owner_profile_id`, never also here. */
export const infraPageProfile = pgTable(
  "infra_page_profile",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => infraPages.id, { onDelete: "cascade" }),
    profileId: text("profile_id")
      .notNull()
      .references(() => infraProfiles.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.profileId] })],
);

/**
 * Status and verification history. Records old -> new AND the acting user, which is what makes "how
 * long has this been banned" and "how many suspensions this quarter" answerable at all.
 *
 * `entity_id` is plain text with NO foreign key, deliberately: the history of a deleted asset is
 * exactly when you most want to read it.
 */
export const infraStatusEvents = pgTable(
  "infra_status_events",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(), // InfraKind
    entityId: text("entity_id").notNull(),
    event: text("event").notNull(), // "status_change" | "verify"
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    reason: text("reason"),
    actorEmail: text("actor_email").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("infra_status_events_entity_idx").on(t.kind, t.entityId, t.at)],
);

// Telegram chats the bot has seen, so an admin can bind one to a media buyer in Settings. Discovery
// only: being here grants nothing. Chat ids are text — Telegram ids exceed 32-bit.
export const telegramChats = pgTable("telegram_chats", {
  chatId: text("chat_id").primaryKey(),
  username: text("username"),
  firstName: text("first_name"),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
});

// Membership here is what makes someone a media buyer: the daily check-in prompts exactly these
// people, matched against the Notion `Owners` people property by PERSON ID (display names drift).
// A third buyer is therefore a Settings action, not a deploy.
export const mediaBuyers = pgTable(
  "media_buyers",
  {
    notionPersonId: text("notion_person_id").primaryKey(),
    displayName: text("display_name").notNull(),
    telegramChatId: text("telegram_chat_id"), // null = unroutable; prompts are still recorded
    active: boolean("active").notNull().default(true),
    boundBy: text("bound_by"),
    boundAt: timestamp("bound_at", { withTimezone: true }),
  },
  (t) => [
    // One chat belongs to at most one buyer. Without this an admin can bind the same discovered
    // chat to two buyers, and that chat then gets two daily lists and two force-reply threads;
    // binding should fail loudly in Settings instead. Partial: null means unbound, not a duplicate.
    uniqueIndex("media_buyers_chat_idx")
      .on(t.telegramChatId)
      .where(sql`${t.telegramChatId} is not null`),
  ],
);

// One row per (local date, board page, buyer). The unique index is what makes the 17:00 job
// idempotent: a worker restart inside the same minute cannot double-prompt.
export const checkinPrompts = pgTable(
  "checkin_prompts",
  {
    id: serial("id").primaryKey(),
    promptDate: date("prompt_date").notNull(),
    notionPageId: text("notion_page_id").notNull(),
    campaignTitle: text("campaign_title").notNull(),
    status: text("status").$type<CheckinStatus>().notNull(), // CheckinStatus; snapshotted at prompt time
    buyerPersonId: text("buyer_person_id").notNull(),
    chatId: text("chat_id"),
    question: text("question").notNull(), // snapshotted, so re-wording never rewrites history
    listMessageId: text("list_message_id"), // the buyer's daily list, for re-rendering
    replyMessageId: text("reply_message_id"), // the force_reply message an answer replies to
    state: text("state").$type<PromptState>().notNull().default("pending"), // PromptState
    answerText: text("answer_text"), // stored BEFORE the Notion write, so an answer is never lost
    notionCommentId: text("notion_comment_id"), // null while state=answered means a retry is owed
    note: text("note"), // last error (send failure, comment failure)
    commentAttempts: integer("comment_attempts").notNull().default(0), // stops an unwritable comment retrying forever
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("checkin_prompts_day_page_buyer_idx").on(
      t.promptDate,
      t.notionPageId,
      t.buyerPersonId,
    ),
    index("checkin_prompts_reply_idx").on(t.chatId, t.replyMessageId),
    index("checkin_prompts_state_idx").on(t.state),
  ],
);

// Makes all three time gates idempotent. Without it the 13:30 gate would re-plan every poll iteration
// on a day with zero in-scope rows, because "no prompts exist" is indistinguishable from "not planned".
//
// One claim column per notification that must not repeat: `reminded_at` for 17:30, `final_noticed_at`
// for the next day's final DM to the buyer, `escalated_at` for the alert-channel post an hour after
// it (`ESCALATION_DELAY_MS`). Each is claimed by conditional update BEFORE its send, so a crash after
// claiming loses one nudge and a crash before it re-runs cleanly — the right way round for an
// at-most-once notification.
//
// The last two were one column until the channel post was delayed: claiming both stages with
// `escalated_at` would either re-DM the buyer when the post came due or post the moment the DM
// landed, which is the simultaneity that made the final reminder pointless.
//
// Idempotent prod migration (this repo applies DDL by hand — there is no drizzle migration folder):
//
//   ALTER TABLE checkin_runs ADD COLUMN IF NOT EXISTS final_noticed_at timestamptz;
//   -- Days escalated under the single-column shape were DM'd at the same instant. Backfilling from
//   -- `escalated_at` is what stops the new 08:00 pass re-sending a FINAL list for every one of them.
//   UPDATE checkin_runs SET final_noticed_at = escalated_at
//     WHERE escalated_at IS NOT NULL AND final_noticed_at IS NULL;
export const checkinRuns = pgTable("checkin_runs", {
  runDate: date("run_date").primaryKey(),
  plannedAt: timestamp("planned_at", { withTimezone: true }),
  promptsCreated: integer("prompts_created").notNull().default(0),
  remindedAt: timestamp("reminded_at", { withTimezone: true }),
  finalNoticedAt: timestamp("final_noticed_at", { withTimezone: true }),
  escalatedAt: timestamp("escalated_at", { withTimezone: true }),
});

// Makes the 10:00 daily performance report at-most-once. `run_date` is the REPORTED date (yesterday),
// not the send date, so the key is stable no matter when the gate actually fires.
//
// The row is claimed BEFORE the send, the opposite trade-off to `checkin_runs`: a duplicate
// performance post is worse than a late one, so a crash mid-send must not re-post. `sent_at` stays
// null when the send fails and `attempts` counts the retries, which is what lets the 30s loop retry a
// transient Telegram failure without ever risking a second successful post.
export const dailyReportRuns = pgTable("daily_report_runs", {
  runDate: date("run_date").primaryKey(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  engagements: integer("engagements").notNull().default(0),
  messages: integer("messages").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  error: text("error"),
});

// The getUpdates cursor. `sync_state` is keyed per ad account and cannot hold this.
export const telegramState = pgTable("telegram_state", {
  id: text("id").primaryKey().default("singleton"),
  updateOffset: bigint("update_offset", { mode: "number" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Saved report recipes. `client_id` NULL = a generic shape whose client is chosen at run time;
// set = a one-click client-bound template. One nullable FK delivers both without override rules.
export const reportTemplates = pgTable(
  "report_templates",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    name: text("name").notNull(),
    clientId: text("client_id").references(() => clients.id, { onDelete: "cascade" }),
    columns: jsonb("columns").notNull(), // string[] catalog keys, IN USER ORDER
    breakdown: text("breakdown").notNull().default("none"),
    // Meta's `time_increment` verbatim: "all_days" | "1" | "7" | "28" | "monthly".
    timeIncrement: text("time_increment").notNull().default("all_days"),
    markup: doublePrecision("markup"),
    rangePreset: text("range_preset"), // a DATE_PRESETS key; null = ask at run time
    campaignIds: jsonb("campaign_ids"), // only legal when clientId is set
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("report_templates_client_idx").on(t.clientId)],
);

// One row per generated report. `exported_at` NULL = draft; the first export freezes the payload as
// the snapshot of what the client actually received. RESTRICT on client_id because clients are
// soft-deleted via removed_at and history must outlive a client leaving the Notion board.
export const reportRuns = pgTable(
  "report_runs",
  {
    id: text("id").primaryKey(),
    templateId: text("template_id").references(() => reportTemplates.id, { onDelete: "set null" }),
    clientId: text("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "restrict" }),
    params: jsonb("params").notNull(), // the exact ClientReportInput used
    payload: jsonb("payload").notNull(), // the frozen ReportPayload
    since: date("since").notNull(),
    until: date("until").notNull(),
    rowCount: integer("row_count").notNull(),
    ranBy: text("ran_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    exportedAt: timestamp("exported_at", { withTimezone: true }),
    exportedFormats: jsonb("exported_formats"), // string[]: "csv" | "pdf"
  },
  (t) => [
    index("report_runs_exported_idx").on(t.exportedAt, t.createdAt),
    index("report_runs_client_idx").on(t.clientId, t.exportedAt),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Client portal (the Base44 "DotAnalytics" app).
//
// OPERATOR-OWNED: no sync job writes any table below. The Meta sync owns `accounts`, `campaigns`
// and the insights tables; everything here is the commercial layer an operator curates on top —
// which brand a client sees, who may see it, and at what markup.
//
// The portal is a DIFFERENT trust domain to the internal dashboard. Its callers are the agency's
// customers, not staff, so they get their own identity table rather than a role inside `users`:
// `provisionFederatedUser()` auto-creates a `users` row for any email the Base44 proxy asserts, and
// pointing a client-facing app at that would both fill the staff Users page with customers and make
// "approved" — a single binary flag that unlocks all 100 ops — the only thing standing between a
// client and the agency's own numbers. See `src/portal/scope.ts`.

/**
 * A brand is what a client SEES: a presentation grouping of one or more ad accounts.
 *
 * Not the same thing as a client. One client (`clients`, synced from Notion) can run several
 * brands, and the portal's whole navigation is brand-first, so the grouping has to exist as its own
 * row rather than being derived from account names.
 *
 * RESTRICT on `client_id`: a brand's figures are only meaningful through its client's campaign
 * ownership (shared and recycled ad accounts make account-based attribution wrong), so a brand must
 * never outlive the client row it resolves through.
 */
export const brands = pgTable(
  "brands",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    clientId: text("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "restrict" }),
    // Client-facing name. Defaults to the owner's (`clients.name`) on create and is no longer typed
    // in by an operator.
    name: text("name").notNull(),
    // RETIRED: no code reads or writes it since website entry was removed; kept, not dropped,
    // because dropping a column is destructive and the stored values are harmless.
    website: text("website"),
    // The DEFAULT advertiser identity the portal's ad previews show for every project this brand
    // covers; a project can override either field in `portal_project_settings`. A null name falls
    // back to `name`; a null photo draws the name's initials. The photo is a public https URL (the
    // admin console uploads it to Base44 storage). Applied as additive DDL on `meta`:
    //   ALTER TABLE brands ADD COLUMN IF NOT EXISTS page_name text;
    //   ALTER TABLE brands ADD COLUMN IF NOT EXISTS page_avatar_url text;
    pageName: text("page_name"),
    pageAvatarUrl: text("page_avatar_url"),
    // RETIRED with the portal's pacing widget: no code reads or writes it. Kept for the same reason
    // as `website`.
    monthlyBudget: doublePrecision("monthly_budget"),
    // RETIRED: the Client default commission is now a dated schedule in `commission_defaults`
    // (`target_kind = 'brand'`), because an undated number re-priced every past day whenever it was
    // edited. No code reads or writes it; its non-null values were copied into the schedule by the
    // seed documented there. Kept, not dropped, for the same reason as `website`.
    defaultCommission: doublePrecision("default_commission"),
    // Which Notion board rows ("projects"/engagements) this brand covers, as page ids.
    // NULL means follow the client: every project it has now and every one it gains later, which
    // is what makes a new month's engagement reach the portal without anyone re-saving the brand.
    // A stored account list would be a cache of a fact that changes upstream. See
    // `src/portal/brand-accounts.ts`.
    projectIds: jsonb("project_ids"), // string[] of Notion page ids, or NULL = all
    // RETIRED the day it shipped: client reports name the event they count (purchases,
    // registrations, leads) rather than an admin-chosen "Key result". No code reads or writes it;
    // kept, not dropped, for the same reason as `website` — it holds only NULLs.
    reportResultMetric: text("report_result_metric"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("brands_client_idx").on(t.clientId)],
);

/**
 * An OPTIONAL narrowing override on a brand's derived account list.
 *
 * Not the primary mapping — `brands.project_ids` is. A brand's accounts come from the Notion board
 * rows it covers, because that fact already exists upstream and re-typing it guarantees a stale
 * second copy. This table exists only for what project grain cannot express: one client running
 * two commercial brands out of a single engagement.
 *
 * **Rows here intersect, never add.** Widening from this table could pull in an account the client
 * does not own, which is the one mistake that leaks data across clients. Empty (the normal case)
 * means no narrowing at all. See `src/portal/brand-accounts.ts`.
 *
 * No FK to `accounts`: that table is sync-owned and a row can disappear when Meta stops returning
 * an account, which must not delete an operator's override.
 */
export const brandAccounts = pgTable(
  "brand_accounts",
  {
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(), // act_<digits>
  },
  (t) => [
    primaryKey({ columns: [t.brandId, t.accountId] }),
    index("brand_accounts_account_idx").on(t.accountId),
  ],
);

/**
 * A portal login. Separate from `users` on purpose — see the block comment above.
 *
 * `email` is the Base44-authenticated address, lowercased, and is the only thing the portal proxy
 * asserts. Unlike `provisionFederatedUser`, nothing here is auto-created: an unknown email is
 * refused outright, so a client cannot bring themselves into existence by signing up on Base44.
 */
export const portalUsers = pgTable("portal_users", {
  id: text("id").primaryKey(), // crypto.randomUUID()
  email: text("email").notNull().unique(), // lowercased
  name: text("name"),
  // "pending" | "approved" | "rejected". Pending grants nothing at all, not even a read.
  status: text("status").notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  invitedBy: text("invited_by").references(() => users.id, { onDelete: "set null" }),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
});

/**
 * What one portal user may see: whole brands (the console's "clients"), one Brand (a group of
 * board rows) within a brand, or single campaigns.
 *
 * Polymorphic (`scope` + `target_id`) rather than nullable FK columns, because Postgres treats
 * NULLs as distinct and a `unique(user, brand_id)` constraint therefore would not stop duplicate
 * campaign grants. One uniqueness rule covers every kind.
 *
 * A `group` grant is one Brand — a group of an owner's board rows, `target_id` = its global id
 * `<owner clients.id>:<group key>` — seen through ONE brand (`parent_id` = `brands.id`): the brand
 * is what decides which rows, accounts and settings apply. `parent_id` is null for the other
 * scopes. `portal_grants_unique` does not include it, so a user holds a given group through at most
 * one brand — `addPortalGrant` refuses a second. Applied as additive DDL on `meta`:
 *   ALTER TABLE portal_grants ADD COLUMN IF NOT EXISTS parent_id text;
 *   CREATE INDEX IF NOT EXISTS portal_grants_parent_idx ON portal_grants (parent_id);
 *
 * `target_id` carries no FK for the same reason `campaign_client_overrides` carries none: a grant
 * pointing at something that no longer exists is simply ignored when the scope is resolved, which
 * is strictly safer than a cascade that silently widens or erases access.
 */
export const portalGrants = pgTable(
  "portal_grants",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    portalUserId: text("portal_user_id")
      .notNull()
      .references(() => portalUsers.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(), // "brand" | "group" | "campaign"
    targetId: text("target_id").notNull(), // brands.id, a group id, or campaigns.id
    parentId: text("parent_id"), // brands.id for a "group" grant; null otherwise
    grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("portal_grants_unique").on(t.portalUserId, t.scope, t.targetId),
    index("portal_grants_target_idx").on(t.scope, t.targetId),
    index("portal_grants_parent_idx").on(t.parentId),
  ],
);

/**
 * Which Brand one Notion board row belongs to, when an admin moved it — the admin console calls a
 * board row an "engagement" of a Brand, a `brands` row a "client".
 *
 * Board rows group into Brands by title automatically (`autoGroupKey` in
 * `src/portal/brand-accounts.ts`: `betonline.ag (August/September)` and `betonline.ag (June 2026)`
 * are one Brand). A row here overrides that for one page: `group_key` is another group's key of the
 * same owner, or a manually named group (`n:<name>`). No row = automatic.
 *
 * Keyed by the Notion page id, which is globally unique; `client_id` records whose board it is on
 * and cascades with the owner. Applied as DDL on `meta` (the table had no rows when its per-row
 * settings columns moved to `portal_group_settings`):
 *   ALTER TABLE portal_project_settings DROP COLUMN IF EXISTS page_name,
 *     DROP COLUMN IF EXISTS page_avatar_url, DROP COLUMN IF EXISTS commission,
 *     ADD COLUMN IF NOT EXISTS group_key text;
 */
export const portalProjectSettings = pgTable(
  "portal_project_settings",
  {
    pageId: text("page_id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    groupKey: text("group_key"), // null = the automatic group
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("portal_project_settings_client_idx").on(t.clientId)],
);

/**
 * A Brand's own settings — a Brand being a group of one owner's board rows (see
 * `portal_project_settings`). Keyed by the owner and the group key, so they survive the owner
 * adding next month's row: the new row joins the same group and gets the same ad page and rate.
 *
 * Sparse: no row, or a null column, inherits — `name` falls back to the derived name, the page
 * fields to the `brands` row's (`page_name`, `page_avatar_url`). The Brand's commission is a dated
 * schedule in `commission_defaults` (`target_kind = 'group'`). Applied as additive DDL on `meta`:
 *   CREATE TABLE IF NOT EXISTS portal_group_settings (
 *     client_id text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
 *     group_key text NOT NULL,
 *     name text, page_name text, page_avatar_url text, commission double precision,
 *     updated_at timestamptz NOT NULL DEFAULT now(),
 *     PRIMARY KEY (client_id, group_key));
 */
export const portalGroupSettings = pgTable(
  "portal_group_settings",
  {
    clientId: text("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    groupKey: text("group_key").notNull(),
    name: text("name"),
    pageName: text("page_name"),
    pageAvatarUrl: text("page_avatar_url"),
    // RETIRED: superseded by `commission_defaults` (`target_kind = 'group'`), for the same reason as
    // `brands.default_commission`. No code reads or writes it; kept, not dropped.
    commission: doublePrecision("commission"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.clientId, t.groupKey] })],
);

/**
 * Commission history per campaign: each row is a rate that applies FROM `from_date` onwards, and
 * the period's end is always derived from the next row. Storing only the start date is what makes
 * overlapping or contradictory periods unrepresentable. Days before a campaign's first row are NOT
 * priced at that row's rate: they inherit the campaign's Brand, then Client, schedule
 * (`commission_defaults`) as it stood on each day — so adding a rate "from today" leaves every
 * earlier figure exactly where it was.
 *
 * This is the agency's margin, so it exists server-side and nowhere else. The portal never receives
 * a rate or a raw spend figure — `src/portal/markup.ts` folds the rate into the numbers before they
 * are serialised. A rate shipped to the browser would tell every client exactly what they are
 * being charged over the odds.
 */
export const campaignCommissions = pgTable(
  "campaign_commissions",
  {
    campaignId: text("campaign_id").notNull(),
    fromDate: date("from_date").notNull(),
    rate: doublePrecision("rate").notNull(), // percent uplift, e.g. 12 = +12%
    setBy: text("set_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.fromDate] })],
);

/**
 * The dated rates beneath a campaign's own history: a Client's default (`target_kind = 'brand'`,
 * `target_id` = `brands.id`) and a Brand's rate (`'group'`, `target_id` = the group's global id
 * `<owner clients.id>:<group key>`, as `groupId()` builds it). Same rule as `campaign_commissions`:
 * a row applies FROM `from_date` until the next row of the same target, so a change of default
 * from a date leaves every earlier day priced as it was. `rate` null hands the days from
 * `from_date` back to the next level down — a Brand to its Client, a Client to
 * `PORTAL_DEFAULT_COMMISSION` — which is how "go back to inheriting" is written without deleting
 * the history that came before it. Resolution (`src/portal/markup.ts`): campaign row in force, else
 * Brand row in force, else Client row in force, else the agency default.
 *
 * Replaces the undated `brands.default_commission` and `portal_group_settings.commission`. A Brand's
 * rows are keyed exactly like its `portal_group_settings` row (owner + group key), and no op ever
 * re-keys a group — renaming stores a name, moving a board row changes which group the row's
 * campaigns count under, not any group's key — so the history stays with its Brand as the
 * settings do. `target_id` carries no FK for the reason `portal_grants.target_id` carries none (it
 * is polymorphic); `removeBrand` deletes a Client's rows itself.
 *
 * Applied as additive DDL on `meta`, then seeded so that no figure the portal shows moves: every
 * non-null scalar becomes one row from 2020-01-01 (`COMMISSION_EARLIEST`, the earliest date an
 * entry may have) — not from the first day of recorded spend, because the sync keeps backfilling
 * older history, and days before a seeded entry would fall through to the agency default. MUST be
 * applied before the code that reads it is deployed — `portalScope()` queries this table on every
 * request.
 *   CREATE TABLE IF NOT EXISTS commission_defaults (
 *     target_kind text NOT NULL CHECK (target_kind IN ('brand', 'group')),
 *     target_id text NOT NULL,
 *     from_date date NOT NULL,
 *     rate double precision,
 *     set_by text REFERENCES users(id) ON DELETE SET NULL,
 *     created_at timestamptz NOT NULL DEFAULT now(),
 *     PRIMARY KEY (target_kind, target_id, from_date));
 *   INSERT INTO commission_defaults (target_kind, target_id, from_date, rate)
 *   SELECT 'brand', b.id, DATE '2020-01-01', b.default_commission
 *     FROM brands b
 *    WHERE b.default_commission IS NOT NULL
 *      AND NOT EXISTS (SELECT 1 FROM commission_defaults d
 *                       WHERE d.target_kind = 'brand' AND d.target_id = b.id)
 *   UNION ALL
 *   SELECT 'group', g.client_id || ':' || g.group_key, DATE '2020-01-01', g.commission
 *     FROM portal_group_settings g
 *    WHERE g.commission IS NOT NULL
 *      AND NOT EXISTS (SELECT 1 FROM commission_defaults d WHERE d.target_kind = 'group'
 *                         AND d.target_id = g.client_id || ':' || g.group_key)
 *   ON CONFLICT (target_kind, target_id, from_date) DO NOTHING;
 */
export const commissionDefaults = pgTable(
  "commission_defaults",
  {
    targetKind: text("target_kind").notNull(), // "brand" | "group" (CHECK in the DDL)
    targetId: text("target_id").notNull(), // brands.id, or a group id `<owner>:<key>`
    fromDate: date("from_date").notNull(),
    rate: doublePrecision("rate"), // percent uplift; null = inherit the next level from this date
    setBy: text("set_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.targetKind, t.targetId, t.fromDate] })],
);

/**
 * A client-facing OVERRIDE for one campaign. Sparse on purpose: most campaigns need no row.
 *
 * The default client-facing name is `campaigns.name`, Meta's own. That is the owner's call and it
 * matches the data — most of these names were already written for a human to read ("Welcome Offer
 * Casino", "Betheboss CA"), so demanding an alias for all 627 would be busywork that leaves the
 * portal empty until it is done.
 *
 * The tail is the part that needs attention, and it is real: of 628 campaigns, 99 carry a
 * " - Copy" suffix, 38 are opaque ids like `fbmdpwa4oUnBF0505cab2266_4`, 13 are Meta's own
 * placeholder text ("New Traffic Campaign with recommended settings"), and 2 embed a URL — one a
 * competitor's tracking domain. `fetchCampaignPresentation()` flags exactly those so an operator
 * can override the name or hide the campaign, instead of the whole feature being gated on naming
 * everything. None currently name a different client: the ones that look like it are attributed to
 * the client they name, by the ownership ladder rather than by their ad account.
 *
 * `alias` null (or no row) = use the Meta name. `hidden` = the explicit opt-out, and now the only
 * way to keep a campaign out of the portal.
 */
export const portalCampaigns = pgTable("portal_campaigns", {
  campaignId: text("campaign_id").primaryKey(),
  alias: text("alias"), // client-facing override; null = fall back to campaigns.name
  hidden: boolean("hidden").notNull().default(false),
  // The section client reports file the campaign under (the "Campaign group" breakdown). NULL = its
  // client-facing name, so campaigns sharing a name report as one. Applied as additive DDL:
  //   ALTER TABLE portal_campaigns ADD COLUMN IF NOT EXISTS report_group text;
  reportGroup: text("report_group"),
  updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One portal assistant turn: who asked, about which brand, what they were told and what it cost.
 *
 * Append-only, and doing two jobs. It is the audit trail of everything the assistant said to a
 * customer — the model is the one surface that phrases our figures in its own words, so what it
 * actually said is kept, not reconstructed. And it is the meter for the per-login daily turn limit
 * (`src/server/fns/portal-chat.ts`), which counts a login's rows since UTC midnight.
 *
 * `viewed_by` is the staff user id when an agency admin ran the turn while previewing the portal
 * as this login; those rows are logged against the login but never counted towards its limit.
 * Deliberately no FK: `ON DELETE SET NULL` would turn a deleted colleague's previews into the
 * client's own turns and spend their quota. `brand_id` is the portal brand id (`portalBrandOf`),
 * also without an FK — a group has no row of its own to point at.
 *
 * The conversation itself lives in the customer's browser; this is a log, not history the
 * assistant replays. Applied as additive DDL on `meta`:
 *   CREATE TABLE IF NOT EXISTS portal_chat_turns (
 *     id text PRIMARY KEY,
 *     portal_user_id text NOT NULL REFERENCES portal_users(id) ON DELETE CASCADE,
 *     brand_id text NOT NULL,
 *     question text NOT NULL,
 *     answer text NOT NULL DEFAULT '',
 *     tool_calls jsonb NOT NULL DEFAULT '[]'::jsonb,
 *     error text,
 *     model text,
 *     cost_usd double precision NOT NULL DEFAULT 0,
 *     viewed_by text,
 *     created_at timestamptz NOT NULL DEFAULT now());
 *   CREATE INDEX IF NOT EXISTS portal_chat_turns_user_created_idx
 *     ON portal_chat_turns (portal_user_id, created_at);
 */
export const portalChatTurns = pgTable(
  "portal_chat_turns",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    portalUserId: text("portal_user_id")
      .notNull()
      .references(() => portalUsers.id, { onDelete: "cascade" }),
    brandId: text("brand_id").notNull(),
    question: text("question").notNull(),
    answer: text("answer").notNull().default(""),
    toolCalls: jsonb("tool_calls")
      .notNull()
      .default(sql`'[]'::jsonb`),
    error: text("error"),
    model: text("model"),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    viewedBy: text("viewed_by"), // staff users.id for an admin preview; null = the client
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("portal_chat_turns_user_created_idx").on(t.portalUserId, t.createdAt)],
);

/**
 * A portal user's saved report builder settings — "templates" on the Reports page. Personal: only
 * the login that saved one lists, loads or changes it.
 *
 * `config` is the builder's own configuration (`templateConfig` in `src/portal/report-schedule.ts`),
 * kept as one validated document because the builder, not the database, is what reads it back. It
 * holds brand and campaign ids as FILTERS: loading a template re-applies them over the caller's
 * current scope, so a template can never reach anything its owner has since lost.
 *
 * `is_default` marks the one the Reports page opens with; `saveReportTemplate` keeps it to at most
 * one per login. Names are unique per login, case-insensitively, so "Save" over an existing name is
 * an update the builder can offer instead of a twin. Applied as additive DDL on `meta`:
 *   CREATE TABLE IF NOT EXISTS portal_report_templates (
 *     id text PRIMARY KEY,
 *     portal_user_id text NOT NULL REFERENCES portal_users(id) ON DELETE CASCADE,
 *     name text NOT NULL,
 *     config jsonb NOT NULL,
 *     is_default boolean NOT NULL DEFAULT false,
 *     created_at timestamptz NOT NULL DEFAULT now(),
 *     updated_at timestamptz NOT NULL DEFAULT now());
 *   CREATE UNIQUE INDEX IF NOT EXISTS portal_report_templates_user_name_idx
 *     ON portal_report_templates (portal_user_id, lower(name));
 */
export const portalReportTemplates = pgTable(
  "portal_report_templates",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    portalUserId: text("portal_user_id")
      .notNull()
      .references(() => portalUsers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    config: jsonb("config").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("portal_report_templates_user_name_idx").on(t.portalUserId, sql`lower(${t.name})`),
  ],
);

/**
 * A portal report emailed on a schedule, to whatever addresses its owner typed.
 *
 * The clock is Base44's: an hourly workflow calls the `report-schedules` function, which asks the
 * VPS which schedules are due (`POST /api/v1/report-schedules/claim`, staff token), stores each
 * report's Excel file and sends what it is handed with Base44's `SendEmail`, and reports back
 * (`…/settle`). See `src/server/fns/portal-report-schedules.ts`.
 *
 * `hour` is on the schedule's own `timezone` wall clock (the creator's browser zone), and
 * `last_run_date` — that zone's calendar date — is the idempotency claim, exactly as
 * `ask_schedules` uses it: it is set before anything is sent, so an overlapping or repeated sweep
 * cannot send the same day twice. `config` is the builder configuration WITHOUT a date range;
 * `period` names the window each send covers and always follows `cadence` (`PERIOD_FOR_CADENCE`).
 *
 * `recipient_emails` are addresses, not logins: the owner may send their own figures to anyone.
 * Applied as additive DDL on `meta`:
 *   CREATE TABLE IF NOT EXISTS portal_report_schedules (
 *     id text PRIMARY KEY,
 *     portal_user_id text NOT NULL REFERENCES portal_users(id) ON DELETE CASCADE,
 *     name text NOT NULL,
 *     config jsonb NOT NULL,
 *     period text NOT NULL,
 *     cadence text NOT NULL,
 *     weekday integer,
 *     month_day integer,
 *     hour integer NOT NULL,
 *     timezone text NOT NULL,
 *     recipient_ids text[] NOT NULL DEFAULT '{}',
 *     active boolean NOT NULL DEFAULT true,
 *     last_run_date text,
 *     last_sent_at timestamptz,
 *     last_status text,
 *     last_note text,
 *     created_at timestamptz NOT NULL DEFAULT now(),
 *     updated_at timestamptz NOT NULL DEFAULT now());
 *   CREATE INDEX IF NOT EXISTS portal_report_schedules_user_idx
 *     ON portal_report_schedules (portal_user_id);
 * then, when recipients became addresses and the period followed the cadence:
 *   ALTER TABLE portal_report_schedules
 *     ADD COLUMN IF NOT EXISTS recipient_emails text[] NOT NULL DEFAULT '{}';
 *   UPDATE portal_report_schedules s SET recipient_emails = ARRAY(
 *       SELECT lower(u.email) FROM unnest(s.recipient_ids) WITH ORDINALITY AS r(id, n)
 *       JOIN portal_users u ON u.id = r.id ORDER BY r.n)
 *     WHERE s.recipient_emails = '{}';
 *   UPDATE portal_report_schedules SET period = CASE cadence WHEN 'daily' THEN 'yesterday'
 *     WHEN 'weekly' THEN 'last_week' ELSE 'last_month' END;
 */
export const portalReportSchedules = pgTable(
  "portal_report_schedules",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    portalUserId: text("portal_user_id")
      .notNull()
      .references(() => portalUsers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    config: jsonb("config").notNull(),
    period: text("period").notNull(), // `SchedulePeriod`, always `PERIOD_FOR_CADENCE[cadence]`
    cadence: text("cadence").notNull(), // "daily" | "weekly" | "monthly"
    weekday: integer("weekday"), // 1=Mon … 7=Sun; only read when cadence = "weekly"
    monthDay: integer("month_day"), // 1-28; only read when cadence = "monthly"
    hour: integer("hour").notNull(), // 0-23 on `timezone`'s clock
    timezone: text("timezone").notNull(), // IANA zone
    // RETIRED when recipients became typed addresses (`recipient_emails`): no code reads or writes
    // it. Kept so the live column and this schema agree and a push proposes no drop.
    recipientIds: text("recipient_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    recipientEmails: text("recipient_emails")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    active: boolean("active").notNull().default(true),
    lastRunDate: text("last_run_date"), // YYYY-MM-DD in `timezone`; the claim
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    lastStatus: text("last_status"), // "sent" | "partial" | "failed" | "skipped"
    lastNote: text("last_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("portal_report_schedules_user_idx").on(t.portalUserId)],
);

/**
 * What a super admin has withheld from the other admins of the DOT Analytics admin console: a whole
 * client (`kind = 'client'`, a `brands.id`), one Brand (`'brand'`, a group's global id
 * `<owner>:<key>`), or a single campaign (`'campaign'`). A campaign is withheld when it, its Brand
 * or its client is.
 *
 * Only the analytics surface reads this: its admin console (`src/server/fns/console-restrictions.ts`,
 * applied to requests the Base44 `staff` function marks `X-Surface: analytics`) and the portal
 * logins of staff who are not superadmins (`src/portal/restrictions.ts`). MetaConsole is
 * deliberately unaffected. Super admins — `users.role = 'superadmin'` — see everything, and a
 * client's own members keep whatever they were granted.
 *
 * No FK on `target_id`, like `portal_grants`: a restriction left behind by a deleted client simply
 * matches nothing. Applied as additive DDL on `meta`:
 *   CREATE TABLE IF NOT EXISTS console_restrictions (
 *     kind text NOT NULL CHECK (kind IN ('client', 'brand', 'campaign')),
 *     target_id text NOT NULL,
 *     created_by text,
 *     created_at timestamptz NOT NULL DEFAULT now(),
 *     PRIMARY KEY (kind, target_id));
 */
export const consoleRestrictions = pgTable(
  "console_restrictions",
  {
    kind: text("kind").notNull(), // "client" | "brand" | "campaign"
    targetId: text("target_id").notNull(),
    createdBy: text("created_by"), // the super admin's email
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.targetId] })],
);

/**
 * Product analytics for DOT Analytics — the client portal and its admin console — readable only by
 * super admins (`src/server/fns/app-analytics-queries.ts`).
 *
 * One row per event, from two sources:
 * - `source = 'client'`: the browser's tracker, batched through `portalTrack` (a client's own
 *   events) or `trackConsoleEvents` (an admin's, including while previewing a client — then
 *   `view_as_email` names the previewed login and the actor stays the admin).
 * - `source = 'server'`: the API transport timing every op it answers (`name = 'api_call'`, `op`,
 *   `duration_ms`, `ok`, `error_code`) and jobs reporting what they did (scheduled report emails).
 *
 * `actor_email` is denormalised so a deleted login's history still reads. `client_ids` are the
 * `brands.id`s (console "clients") the portal was showing when the event happened. `props` holds
 * the event's own small, validated fields (`src/server/fns/app-events.ts`). No FKs: an event
 * outlives whatever it mentions. Old rows are pruned by age. Applied as additive DDL on `meta`:
 *   CREATE TABLE IF NOT EXISTS app_events (
 *     id bigserial PRIMARY KEY,
 *     occurred_at timestamptz NOT NULL,
 *     received_at timestamptz NOT NULL DEFAULT now(),
 *     surface text NOT NULL,
 *     source text NOT NULL,
 *     name text NOT NULL,
 *     actor_kind text NOT NULL,
 *     actor_id text,
 *     actor_email text,
 *     view_as_email text,
 *     session_id text,
 *     path text,
 *     op text,
 *     client_ids text[] NOT NULL DEFAULT '{}',
 *     duration_ms integer,
 *     ok boolean,
 *     error_code text,
 *     props jsonb NOT NULL DEFAULT '{}'::jsonb);
 *   CREATE INDEX IF NOT EXISTS app_events_occurred_idx ON app_events (occurred_at);
 *   CREATE INDEX IF NOT EXISTS app_events_actor_idx ON app_events (actor_email, occurred_at);
 *   CREATE INDEX IF NOT EXISTS app_events_name_idx ON app_events (name, occurred_at);
 *   CREATE INDEX IF NOT EXISTS app_events_session_idx ON app_events (session_id);
 */
export const appEvents = pgTable(
  "app_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    surface: text("surface").notNull(), // "portal" | "console" | "server"
    source: text("source").notNull(), // "client" | "server"
    name: text("name").notNull(), // event name, e.g. "page_view", "api_call", "report_generate"
    actorKind: text("actor_kind").notNull(), // "client" (portal_users) | "staff" (users) | "system"
    actorId: text("actor_id"), // portal_users.id or users.id
    actorEmail: text("actor_email"), // lowercased
    viewAsEmail: text("view_as_email"), // the portal login an admin was previewing
    sessionId: text("session_id"), // browser tab session; null for server events
    path: text("path"), // normalised route, e.g. "/campaigns/:id"
    op: text("op"), // the API op, for "api_call"
    clientIds: text("client_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    durationMs: integer("duration_ms"),
    ok: boolean("ok"),
    errorCode: text("error_code"),
    props: jsonb("props")
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => [
    index("app_events_occurred_idx").on(t.occurredAt),
    index("app_events_actor_idx").on(t.actorEmail, t.occurredAt),
    index("app_events_name_idx").on(t.name, t.occurredAt),
    index("app_events_session_idx").on(t.sessionId),
  ],
);

/**
 * A saved report recipe sent as CSV to one Telegram chat on a cadence, by the worker
 * (`src/sync/jobs/telegram-reports.ts`). Managed only from the IP-only page `/scheduled-reports`;
 * see docs/scheduled-reports.md. The recipe columns mirror `ReportRecipe` (`src/lib/scheduled-report.ts`).
 *
 * `run_date` is the Berlin date of the last claimed send. The worker claims it with a conditional
 * update BEFORE building and sending; `sent_at` stays null on failure and `attempts` counts tries, so
 * the 30s loop retries a transient Telegram failure a bounded number of times — the same trade as
 * `daily_report_runs`.
 *
 * RESTRICT on client_id, like report_runs: clients are soft-deleted via removed_at, never deleted.
 * DDL: deploy/ddl/2026-10-28-adset-reports.sql, then 2026-10-28-scheduled-reports.sql (by hand).
 */
export const telegramReportSchedules = pgTable("telegram_report_schedules", {
  id: text("id").primaryKey(), // crypto.randomUUID()
  name: text("name").notNull(),
  clientId: text("client_id")
    .notNull()
    .references(() => clients.id, { onDelete: "restrict" }),
  brands: jsonb("brands").notNull().default([]), // string[] brand keys; [] = whole client
  campaignIds: jsonb("campaign_ids").notNull().default([]), // string[]; [] = every campaign in scope
  columns: jsonb("columns").notNull(), // string[] catalog keys, IN USER ORDER
  breakdown: text("breakdown").notNull().default("adset"),
  timeIncrement: text("time_increment").notNull().default("1"), // Meta's time_increment verbatim
  rangePreset: text("range_preset").notNull().default("yesterday"), // a DATE_PRESETS key
  markup: doublePrecision("markup"),
  modeled: boolean("modeled").notNull().default(false), // interrupted days replaced by an estimate
  // Renames, column headers and the split (`ReportAdjustments`); {} = none.
  adjustments: jsonb("adjustments").notNull().default({}),
  // The sent file's name without extension; {since}, {until}, {today} are filled. Null = generated.
  filename: text("filename"),
  filenameModeled: boolean("filename_modeled").notNull().default(false), // append "_modeled"
  chatId: text("chat_id").notNull(), // Telegram ids exceed 32-bit, hence text
  cadence: text("cadence").notNull().default("daily"), // daily | weekdays | weekly | monthly
  weekday: integer("weekday"), // 1 = Monday, for weekly
  monthDay: integer("month_day"), // 1-28, for monthly
  hour: integer("hour").notNull().default(10), // Berlin wall clock
  minute: integer("minute").notNull().default(0),
  active: boolean("active").notNull().default(true),
  runDate: date("run_date"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Saved recipes of the scheduled-reports page, independent of the Report Builder's
 * `report_templates`: this module's recipes carry brands, identity columns and modeling, which that
 * table cannot hold, and editing one must never change the other. `recipe` is a `ReportRecipe`,
 * validated on save (`src/server/fns/scheduled-reports.ts`).
 * DDL: deploy/ddl/2026-10-28-report-templates.sql.
 */
export const telegramReportTemplates = pgTable("telegram_report_templates", {
  id: text("id").primaryKey(), // crypto.randomUUID()
  name: text("name").notNull(),
  recipe: jsonb("recipe").notNull(),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
