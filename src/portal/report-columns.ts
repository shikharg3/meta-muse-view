import {
  GROUP_LABELS,
  metric,
  type MetricGroup,
  type MetricSource,
  type ReportColumnKind,
} from "@/lib/report-catalog";

/**
 * The client portal's report builder: which rows a report can be split into and which columns it
 * can show.
 *
 * Client-safe on purpose (no database, no server imports): it is the vocabulary a client's saved
 * templates and schedules are written in (`./report-schedule.ts`), the payload of the
 * `portalReportCatalog` op, and the descriptor table `buildRows` resolves every cell through. One
 * table for all three means a column the picker offers is, by construction, a column the server
 * can compute and an email can print.
 *
 * Built on the internal catalog (`@/lib/report-catalog`) wherever the meaning matches — same
 * sources, same ratios — with client-facing labels, groups and hints of its own. The fourteen
 * keys the portal shipped with (`spend` … `convRate`) keep their keys and their portal meaning,
 * because saved templates and schedules store them.
 *
 * Every cost and ratio is DERIVED at report time from the client-facing (marked-up) spend; no
 * stored cost or rate is ever read. Catalog metrics deliberately NOT offered, and why:
 *
 * - `social_spend`, `marketing_messages_spend` — spend-like money beside the client's own spend
 *   would let a client compare the two figures.
 * - `purchases` — the Purchases family IS the portal's `deposits` (labelled "Purchases"). Its value
 *   and cost columns stay, labelled "Purchase value" and "Cost per purchase".
 * - `conversion_value` — the same omni_purchase value as the portal's `revenue` (the synced
 *   `conversion_values` column is exactly that figure); the catalog's `roas` likewise IS the
 *   portal's `roas`, so the portal key carries it.
 * - `event_link_clicks`, `cost_per_link_clicks` — duplicates of `link_clicks` and
 *   `cost_per_link_click`. In production the `link_click` action equals `inline_link_clicks` on
 *   every campaign, ad set and ad row, so `link_clicks` reads the action — which the location,
 *   audience and delivery breakdowns also carry — rather than the scalar, which they do not.
 * - `value_link_clicks`, `value_post_engagements`, `value_video_views`,
 *   `value_landing_page_views`, `value_messaging_conversations` — Meta attaches no value to these
 *   actions (production `action_values` hold only lead, purchase and custom-pixel types), so the
 *   columns could only ever read 0.
 */

export type ColumnKind = "int" | "money" | "pct" | "float" | "multiple";

export interface CatalogColumn {
  key: string;
  label: string;
  /** Display label of the picker group. */
  group: string;
  kind: ColumnKind;
  hint: string;
  /**
   * Breakdown keys this column is answered null on, for want of data: the field is not on those
   * rows (`suppliesLeaf`). Empty = available on every breakdown.
   */
  notFor: PortalReportBreakdown[];
}

export interface CatalogBreakdown {
  key: string;
  label: string;
  group: string;
  hint: string;
}

/**
 * Where a portal column's value comes from. Never Meta's objective-dependent "result": the portal
 * reports each client's admin-chosen Key result instead (`KEY_RESULT_METRICS`).
 */
export type PortalSource = Exclude<MetricSource, { kind: "result" }>;

/** A column with where its value comes from. Server-side only: the op strips `source`. */
export interface PortalColumnDef extends CatalogColumn {
  /** Derived dependencies name PORTAL column keys, never catalog-only ones. */
  source: PortalSource;
  /**
   * A derived column's denominator: the dependency whose 0 leaves the column undefined — a cost
   * per nothing, a rate of nothing — which the report answers null rather than a 0 that reads as
   * "free". Every derived source is a ratio, `deps: [numerator, denominator]`.
   */
  per?: string;
}

/** A source that reads a row rather than other columns. */
export type ColumnLeaf = Exclude<PortalSource, { kind: "derived" }>;

// ── breakdowns ────────────────────────────────────────────────────────────────────────────────

/** The row axis. Keys are stable API values: saved templates and schedules store them. */
export const PORTAL_REPORT_BREAKDOWNS = [
  { key: "total", label: "Brand", group: "Structure", hint: "One row per brand" },
  { key: "campaign", label: "Campaign", group: "Structure", hint: "One row per campaign" },
  {
    key: "group",
    label: "Campaign group",
    group: "Structure",
    hint: "One row per group of campaigns: campaigns with the same name count as one, and your account team can group others",
  },
  {
    key: "adset",
    label: "Audience (ad set)",
    group: "Structure",
    hint: "One row per audience your campaigns target",
  },
  { key: "ad", label: "Ad", group: "Structure", hint: "One row per ad" },
  { key: "age", label: "Age", group: "Audience", hint: "Split by the age of the people reached" },
  {
    key: "gender",
    label: "Gender",
    group: "Audience",
    hint: "Split by the gender of the people reached",
  },
  {
    key: "age_gender",
    label: "Age & gender",
    group: "Audience",
    hint: "Split by age and gender together, like 25-34 · Women",
  },
  {
    key: "country",
    label: "Country",
    group: "Location",
    hint: "Split by the country people were in when they saw your ads",
  },
  { key: "region", label: "Region", group: "Location", hint: "Split by state or region" },
  {
    key: "platform",
    label: "Platform",
    group: "Delivery",
    hint: "Split by app: Facebook, Instagram, Messenger and more",
  },
  {
    key: "placement",
    label: "Placement",
    group: "Delivery",
    hint: "Split by app, position and device, like Instagram · Reels · iPhone",
  },
  {
    key: "device",
    label: "Device",
    group: "Delivery",
    hint: "Split by mobile app, mobile web and desktop",
  },
  {
    key: "hour",
    label: "Hour of day",
    group: "Time",
    hint: "Split by the hour your ads were shown, in your ad account's time zone",
  },
] as const satisfies readonly CatalogBreakdown[];

export type PortalReportBreakdown = (typeof PORTAL_REPORT_BREAKDOWNS)[number]["key"];

/** `z.enum` needs a non-empty tuple. */
export const PORTAL_REPORT_BREAKDOWN_KEYS = PORTAL_REPORT_BREAKDOWNS.map((b) => b.key) as [
  PortalReportBreakdown,
  ...PortalReportBreakdown[],
];

/** Brand, campaign, ad set and ad rows are whole `insights_daily` rows: every column exists there. */
export const isStructureBreakdown = (b: PortalReportBreakdown): boolean =>
  breakdownOf(b).group === "Structure";

export function breakdownOf(key: PortalReportBreakdown): CatalogBreakdown {
  return PORTAL_REPORT_BREAKDOWNS.find((b) => b.key === key) ?? PORTAL_REPORT_BREAKDOWNS[0];
}

// ── columns ───────────────────────────────────────────────────────────────────────────────────

/**
 * Fields a location, audience, delivery or time breakdown row carries as numbers. Its `actions` and
 * `action_values` ride along too, so event, action and result sources are usually there as well.
 */
const BREAKDOWN_FIELDS: Record<string, true> = {
  spend: true,
  impressions: true,
  clicks: true,
  reach: true,
  conversions: true,
  conversion_values: true,
};

/**
 * Event families Meta records on its own apps. It still reports these by region; website and app
 * conversions it does not — in production every region row carries on-platform actions only and no
 * `action_values` at all, so their conversion columns would read a confident, wrong 0.
 */
const ON_PLATFORM_FAMILIES: Record<string, true> = {
  "Link clicks": true,
  "Post engagements": true,
  "Video views": true,
};

/**
 * Whether a breakdown's rows can supply a source. The ONE rule both the picker (`notFor`) and the
 * report engine (which answers null where this is false) read, so they cannot disagree.
 *
 * Brand, campaign, ad set and ad rows are whole `insights_daily` rows and supply everything. A
 * segment row supplies `BREAKDOWN_FIELDS` and its actions, with two gaps found in production:
 * hourly stats carry no reach (the stored 0 means "not reported", not "nobody"), and region rows
 * carry no website conversions, conversion values or `action_values`.
 */
export function suppliesLeaf(breakdown: PortalReportBreakdown, leaf: ColumnLeaf): boolean {
  if (isStructureBreakdown(breakdown)) return true;
  if (leaf.kind === "scalar" && BREAKDOWN_FIELDS[leaf.field] !== true) return false;
  if (breakdown === "hour") return !(leaf.kind === "scalar" && leaf.field === "reach");
  if (breakdown === "region") {
    switch (leaf.kind) {
      case "action":
        return false;
      case "scalar":
        return leaf.field !== "conversions" && leaf.field !== "conversion_values";
      case "event":
        return leaf.measure === "count" && ON_PLATFORM_FAMILIES[leaf.family] === true;
    }
  }
  return true;
}

/**
 * Counts of distinct people rather than events. A row takes, per entity in it (campaign, or ad
 * set / ad on those breakdowns), that entity's LARGEST single day within the row, and sums those —
 * the convention the Overview's Reach tile uses, so a report and the dashboard agree.
 */
const DEDUPED_FIELDS: Record<string, true> = {
  reach: true,
  unique_clicks: true,
  full_view_reach: true,
  unique_inline_link_clicks: true,
  unique_outbound_clicks: true,
  unique_video_view_15_sec: true,
};

export const isDedupedField = (field: string): boolean => DEDUPED_FIELDS[field] === true;

const ratio = (num: string, den: string, scale = 1): MetricSource => ({
  kind: "derived",
  deps: [num, den],
  fn: (v) => (v[den] ? (v[num] / v[den]) * scale : 0),
});

interface Overlay {
  /** Required for keys the internal catalog does not have, or means differently. */
  source?: MetricSource;
  kind?: ColumnKind;
  group?: MetricGroup;
}

/** [key, label, hint, overlay?] — catalog key unless the overlay supplies a source. */
type Entry = [key: string, label: string, hint: string, overlay?: Overlay];

/** Display order: picker groups in `GROUP_LABELS` order, the portal's own keys first in each. */
const ENTRIES: Entry[] = [
  // ---- delivery
  ["spend", "Spend", "What was spent on your ads in this period"],
  ["impressions", "Impressions", "How many times your ads were shown"],
  ["reach", "Reach", "People who saw your ads at least once"],
  ["cpm", "CPM", "Cost per 1,000 impressions"],
  ["frequency", "Frequency", "Average number of times each person saw your ads"],
  ["cpp", "Cost per 1,000 reached", "Cost to reach 1,000 people"],
  ["full_view_impressions", "Full-view impressions", "Times your whole ad was on screen"],
  ["full_view_reach", "Full-view reach", "People who saw your whole ad on screen"],

  // ---- clicks & traffic
  ["clicks", "Clicks", "Clicks on your ads"],
  ["ctr", "CTR", "Click-through rate: clicks ÷ impressions"],
  ["cpc", "CPC", "Cost per click: spend ÷ clicks"],
  [
    "link_clicks",
    "Link clicks",
    "Clicks on links that lead to your site or app",
    { source: { kind: "event", family: "Link clicks", measure: "count" } },
  ],
  ["link_ctr", "Link CTR", "Link clicks ÷ impressions"],
  ["unique_clicks", "Unique clicks", "People who clicked your ads"],
  ["unique_ctr", "Unique CTR", "People who clicked ÷ impressions"],
  ["unique_inline_link_clicks", "Unique link clicks", "People who clicked a link in your ads"],
  [
    "unique_outbound_clicks",
    "Unique outbound clicks",
    "People who clicked through to a site or app outside Meta",
  ],
  ["shop_clicks", "Shop clicks", "Clicks that opened your shop"],

  // ---- engagement
  [
    "event_post_engagements",
    "Post engagements",
    "Reactions, comments, shares, clicks and video plays on your ads",
    { group: "engagement" },
  ],
  [
    "inline_post_engagement",
    "Inline post engagements",
    "Actions on your ads themselves, counted within a day of the click",
  ],
  [
    "instagram_profile_visits",
    "Instagram profile visits",
    "Visits to your Instagram profile from your ads",
  ],
  [
    "instagram_upcoming_event_reminders_set",
    "Instagram event reminders",
    "Reminders set for your upcoming event on Instagram",
  ],

  // ---- video
  ["video_play_actions", "Video plays", "Times your video started playing"],
  [
    "event_video_views",
    "3-second video views",
    "Times your video played for at least 3 seconds",
    { group: "video" },
  ],
  [
    "video_continuous_2_sec_watched_actions",
    "2-second continuous views",
    "Times your video played for 2 seconds without a break",
  ],
  [
    "video_6_sec_watched_actions",
    "6-second views",
    "Times your video played for at least 6 seconds",
  ],
  [
    "video_15_sec_watched_actions",
    "15-second views",
    "Times your video played for at least 15 seconds",
  ],
  [
    "unique_video_view_15_sec",
    "Unique 15-second views",
    "People who watched your video for at least 15 seconds",
  ],
  [
    "video_30_sec_watched_actions",
    "30-second views",
    "Times your video played for at least 30 seconds",
  ],
  ["video_p25_watched_actions", "Watched to 25%", "Times your video was watched to a quarter"],
  ["video_p50_watched_actions", "Watched to 50%", "Times your video was watched halfway"],
  ["video_p75_watched_actions", "Watched to 75%", "Times your video was watched to three quarters"],
  ["video_p95_watched_actions", "Watched to 95%", "Times your video was watched almost to the end"],
  ["video_p100_watched_actions", "Watched to 100%", "Times your video was watched to the end"],
  ["video_thruplay_watched_actions", "ThruPlays", "Plays to the end, or for at least 15 seconds"],
  ["hook_rate", "Hook rate", "Share of impressions where the video was watched to 25%"],
  ["hold_rate", "Hold rate", "Share of impressions where the video was watched to the end"],

  // ---- conversions
  [
    "conversions",
    "Conversions",
    "Actions tracked after someone saw or clicked an ad",
    { source: { kind: "scalar", field: "conversions" } },
  ],
  [
    "convRate",
    "Conv. rate",
    "Conversion rate: conversions ÷ clicks",
    { source: ratio("conversions", "clicks", 100), kind: "pct", group: "conversions" },
  ],
  ["registrations", "Registrations", "New accounts created from your ads"],
  [
    "deposits",
    "Purchases",
    "Purchases made by players from your ads",
    {
      source: { kind: "event", family: "Purchases", measure: "count" },
      kind: "int",
      group: "conversions",
    },
  ],
  ["leads", "Leads", "Leads from forms and your website"],
  ["landing_page_views", "Landing page views", "Times your landing page loaded after an ad click"],
  ["initiate_checkout", "Checkouts started", "Checkouts started after someone saw your ads"],
  ["event_add_to_cart", "Adds to cart", "Items added to a cart"],
  ["event_view_content", "Content views", "Key pages or items viewed"],
  ["event_add_payment_info", "Payment info added", "Times payment details were added"],
  ["event_subscriptions", "Subscriptions", "Subscriptions started"],
  ["event_trials_started", "Trials started", "Free trials started"],
  ["event_searches", "Searches", "Searches made on your site or app"],
  ["event_contacts", "Contacts", "Times people contacted you"],
  ["event_app_installs", "App installs", "App installs from your ads"],
  ["shops_assisted_purchases", "Shop purchases", "Purchases made through your shop"],
  [
    "marketing_messages_website_purchase",
    "Purchases from messages",
    "Purchases made after a marketing message",
  ],
  [
    "marketing_messages_website_add_to_cart",
    "Adds to cart from messages",
    "Items added to a cart after a marketing message",
  ],
  [
    "marketing_messages_website_initiate_checkout",
    "Checkouts from messages",
    "Checkouts started after a marketing message",
  ],

  // ---- conversion value
  [
    "revenue",
    "Revenue",
    "Value of the conversions your ads brought in",
    {
      source: { kind: "scalar", field: "conversion_values" },
      kind: "money",
      group: "value",
    },
  ],
  [
    "roas",
    "ROAS",
    "Return on ad spend: revenue ÷ spend",
    { source: ratio("revenue", "spend"), kind: "multiple" },
  ],
  ["value_purchases", "Purchase value", "Total value of the purchases from your ads"],
  [
    "avg_order_value",
    "Avg. purchase value",
    "Average value of a purchase: revenue ÷ purchases",
    { source: ratio("revenue", "deposits") },
  ],
  ["value_registrations", "Registration value", "Value reported for registrations"],
  ["value_leads", "Lead value", "Value reported for leads"],
  ["value_add_to_cart", "Add-to-cart value", "Value of the items added to a cart"],
  ["value_checkouts_initiated", "Checkout value", "Value of the checkouts started"],
  ["value_view_content", "Content view value", "Value reported for content views"],
  [
    "value_add_payment_info",
    "Payment info value",
    "Value reported when payment details were added",
  ],
  ["value_subscriptions", "Subscription value", "Value of the subscriptions started"],
  ["value_trials_started", "Trial value", "Value reported for trials started"],
  ["value_searches", "Search value", "Value reported for searches"],
  ["value_contacts", "Contact value", "Value reported for contacts"],
  ["value_app_installs", "App install value", "Value reported for app installs"],
  [
    "marketing_messages_website_purchase_values",
    "Purchase value from messages",
    "Value of the purchases made after a marketing message",
  ],

  // ---- cost per
  [
    "costPerConv",
    "Cost / conv",
    "Cost per conversion: spend ÷ conversions",
    { source: ratio("spend", "conversions"), kind: "money", group: "cost" },
  ],
  ["cost_per_registration", "Cost per registration", "Spend ÷ registrations"],
  [
    "cost_per_purchase",
    "Cost per purchase",
    "Spend ÷ purchases",
    { source: ratio("spend", "deposits") },
  ],
  ["cost_per_lead", "Cost per lead", "Spend ÷ leads"],
  ["cost_per_link_click", "Cost per link click", "Spend ÷ link clicks"],
  ["cost_per_unique_click", "Cost per unique click", "Spend ÷ people who clicked"],
  [
    "cost_per_unique_outbound_click",
    "Cost per unique outbound click",
    "Spend ÷ people who clicked through to a site or app",
  ],
  ["cost_per_landing_page_views", "Cost per landing page view", "Spend ÷ landing page views"],
  ["cost_per_checkouts_initiated", "Cost per checkout", "Spend ÷ checkouts started"],
  ["cost_per_add_to_cart", "Cost per add to cart", "Spend ÷ adds to cart"],
  ["cost_per_view_content", "Cost per content view", "Spend ÷ content views"],
  ["cost_per_add_payment_info", "Cost per payment info added", "Spend ÷ payment info added"],
  ["cost_per_subscriptions", "Cost per subscription", "Spend ÷ subscriptions"],
  ["cost_per_trials_started", "Cost per trial", "Spend ÷ trials started"],
  ["cost_per_searches", "Cost per search", "Spend ÷ searches"],
  ["cost_per_contacts", "Cost per contact", "Spend ÷ contacts"],
  ["cost_per_app_installs", "Cost per app install", "Spend ÷ app installs"],
  ["cost_per_messaging_conversations", "Cost per conversation", "Spend ÷ conversations started"],
  ["cost_per_post_engagements", "Cost per post engagement", "Spend ÷ post engagements"],
  ["cost_per_post_engagement", "Cost per inline engagement", "Spend ÷ inline post engagements"],
  ["cost_per_video_views", "Cost per 3-second view", "Spend ÷ 3-second video views"],
  ["cost_per_thruplay", "Cost per ThruPlay", "Spend ÷ ThruPlays"],
  ["cost_per_message_delivered", "Cost per message delivered", "Spend ÷ messages delivered"],
  ["cost_per_message_link_click", "Cost per message link click", "Spend ÷ message link clicks"],

  // ---- messaging
  [
    "event_messaging_conversations",
    "Conversations started",
    "Conversations people started with you in messages",
    { group: "messaging" },
  ],
  ["marketing_messages_sent", "Messages sent", "Marketing messages sent"],
  ["marketing_messages_delivered", "Messages delivered", "Marketing messages delivered"],
  ["marketing_messages_read", "Messages read", "Marketing messages opened"],
  ["message_read_rate", "Message read rate", "Messages read ÷ messages delivered"],
  [
    "marketing_messages_link_btn_click",
    "Message link clicks",
    "Clicks on links in marketing messages",
  ],
  [
    "marketing_messages_quick_reply_btn_click",
    "Message quick replies",
    "Quick-reply buttons tapped in marketing messages",
  ],
];

const KIND: Record<Exclude<ReportColumnKind, "text">, ColumnKind> = {
  int: "int",
  money: "money",
  float: "float",
  pct: "pct",
};

/**
 * Resolve the entries against the internal catalog. Throws on a key the catalog lacks, or on a
 * derived source that is not a two-part ratio: like `resultSpec`'s unknown family, a typo would
 * otherwise ship a column that always reads 0, and the first import in any test or dev run is where
 * that should surface.
 */
function resolveEntries(): Omit<PortalColumnDef, "notFor">[] {
  return ENTRIES.map(([key, label, hint, overlay = {}]) => {
    const base = metric(key);
    const source = overlay.source ?? base?.source;
    const group = overlay.group ?? base?.group;
    const baseKind = base && base.kind !== "text" ? KIND[base.kind] : undefined;
    const kind = overlay.kind ?? baseKind;
    if (!source || !group || !kind) {
      throw new Error(`report-columns: "${key}" is neither in the catalog nor fully defined`);
    }
    if (source.kind === "result") {
      throw new Error(`report-columns: "${key}" reads Meta's Results; use the Key result instead`);
    }
    if (source.kind === "derived" && source.deps.length !== 2) {
      throw new Error(`report-columns: derived "${key}" is not a [numerator, denominator] ratio`);
    }
    const per = source.kind === "derived" ? source.deps[1] : undefined;
    return { key, label, group: GROUP_LABELS[group], kind, hint, source, per };
  });
}

const RESOLVED = resolveEntries();
const RESOLVED_BY_KEY = new Map(RESOLVED.map((c) => [c.key, c]));

/**
 * The sources a column reads off a row, following derived dependencies. Throws on a dependency that
 * is not a portal column, for the same reason as `resolveEntries`.
 */
function walkLeaves(key: string, out: ColumnLeaf[], seen: Set<string>): void {
  if (seen.has(key)) return;
  seen.add(key);
  const col = RESOLVED_BY_KEY.get(key);
  if (!col) throw new Error(`report-columns: dependency "${key}" is not a portal column`);
  if (col.source.kind === "derived") {
    for (const dep of col.source.deps) walkLeaves(dep, out, seen);
  } else {
    out.push(col.source);
  }
}

const LEAVES = new Map<string, readonly ColumnLeaf[]>(
  RESOLVED.map((c) => {
    const out: ColumnLeaf[] = [];
    walkLeaves(c.key, out, new Set());
    return [c.key, out];
  }),
);

/** The row sources behind a column, its derived dependencies followed to the end. */
export const columnLeaves = (key: string): readonly ColumnLeaf[] => LEAVES.get(key) ?? [];

export const PORTAL_REPORT_COLUMNS: readonly PortalColumnDef[] = RESOLVED.map((c) => ({
  ...c,
  notFor: PORTAL_REPORT_BREAKDOWN_KEYS.filter(
    (b) => !columnLeaves(c.key).every((leaf) => suppliesLeaf(b, leaf)),
  ),
}));

const BY_KEY = new Map(PORTAL_REPORT_COLUMNS.map((c) => [c.key, c]));

export const portalColumn = (key: string): PortalColumnDef | undefined => BY_KEY.get(key);

// ── the Key result ────────────────────────────────────────────────────────────────────────────

/**
 * What an admin may pick as a client's Key result: one event count, with the column that costs it.
 *
 * It replaces Meta's "Results", which is objective-dependent — a registration on one campaign, a
 * landing page view on the next — so a client's report could never say what it was counting. The
 * Key result is one named metric per client (`brands.report_result_metric`), and a report shows it
 * under that metric's own name.
 *
 * Checked at load like the entries: a `key` that is not an event count, or a `cost` that is not
 * spend over it, would ship a Key result reading 0, and the first import is where that surfaces.
 */
export const KEY_RESULT_METRICS: readonly { key: string; cost: string }[] = [
  { key: "deposits", cost: "cost_per_purchase" },
  { key: "registrations", cost: "cost_per_registration" },
  { key: "leads", cost: "cost_per_lead" },
  { key: "landing_page_views", cost: "cost_per_landing_page_views" },
  { key: "link_clicks", cost: "cost_per_link_click" },
  { key: "initiate_checkout", cost: "cost_per_checkouts_initiated" },
  { key: "event_add_to_cart", cost: "cost_per_add_to_cart" },
  { key: "event_view_content", cost: "cost_per_view_content" },
  { key: "event_add_payment_info", cost: "cost_per_add_payment_info" },
  { key: "event_subscriptions", cost: "cost_per_subscriptions" },
  { key: "event_trials_started", cost: "cost_per_trials_started" },
  { key: "event_searches", cost: "cost_per_searches" },
  { key: "event_contacts", cost: "cost_per_contacts" },
  { key: "event_app_installs", cost: "cost_per_app_installs" },
  { key: "event_messaging_conversations", cost: "cost_per_messaging_conversations" },
  { key: "event_post_engagements", cost: "cost_per_post_engagements" },
  { key: "event_video_views", cost: "cost_per_video_views" },
];

for (const m of KEY_RESULT_METRICS) {
  const count = BY_KEY.get(m.key)?.source;
  const cost = BY_KEY.get(m.cost)?.source;
  const isCount = count?.kind === "event" && count.measure === "count";
  const costsIt = cost?.kind === "derived" && cost.deps[0] === "spend" && cost.deps[1] === m.key;
  if (!isCount || !costsIt) {
    throw new Error(
      `report-columns: Key result "${m.key}" is not an event count costed by "${m.cost}"`,
    );
  }
}

/** A client's Key result until an admin picks one: purchases, the FTD event. */
export const DEFAULT_KEY_RESULT = "deposits";

/** The Key result a client's stored choice stands for; a missing or retired choice is the default. */
export const keyResultMetric = (stored: string | null | undefined): string =>
  stored && KEY_RESULT_METRICS.some((m) => m.key === stored) ? stored : DEFAULT_KEY_RESULT;

type KeyResultKey = "results" | "cost_per_result";

/**
 * The two catalog keys that stand for the Key result. Their keys are the ones Meta's Results had,
 * so templates and schedules saved with those columns now show the Key result. They are never
 * planned: `expandKeyResults` swaps each for the real column of every client's chosen metric.
 */
const KEY_RESULT_COLUMNS: Record<
  KeyResultKey,
  {
    column: CatalogColumn;
    /** The real column it becomes for one chosen metric. */
    pick: (m: { key: string; cost: string }) => string;
    /** The picker lists it right after this column. */
    after: string;
  }
> = {
  results: {
    column: {
      key: "results",
      label: "Key result",
      group: GROUP_LABELS.conversions,
      kind: "int",
      hint: "The result your account team tracks for you, like purchases, registrations or leads. It shows under that result's name",
      notFor: [],
    },
    pick: (m) => m.key,
    after: "deposits",
  },
  cost_per_result: {
    column: {
      key: "cost_per_result",
      label: "Cost per key result",
      group: GROUP_LABELS.cost,
      kind: "money",
      hint: "Spend ÷ your key result. It shows under that result's name, like Cost per registration",
      notFor: [],
    },
    pick: (m) => m.cost,
    after: "costPerConv",
  },
};

const isKeyResultKey = (key: string): key is KeyResultKey => Object.hasOwn(KEY_RESULT_COLUMNS, key);

/**
 * `keys` with each Key result stand-in replaced by the real column of every metric in `metrics` —
 * the Key results of the report's clients — and duplicates dropped, first place kept. A report over
 * two clients that chose differently shows both metrics, each under its own name, rather than one
 * column whose meaning changes from row to row.
 */
export function expandKeyResults(keys: readonly string[], metrics: readonly string[]): string[] {
  const out: string[] = [];
  const add = (key: string) => {
    if (!out.includes(key)) out.push(key);
  };
  for (const key of keys) {
    if (!isKeyResultKey(key)) {
      add(key);
      continue;
    }
    for (const metric of metrics) {
      const m = KEY_RESULT_METRICS.find((x) => x.key === metric);
      if (m) add(KEY_RESULT_COLUMNS[key].pick(m));
    }
  }
  return out;
}

/** The Key result choices an admin is offered, with the client-facing name each shows under. */
export const KEY_RESULT_OPTIONS: readonly { key: string; label: string }[] = KEY_RESULT_METRICS.map(
  (m) => ({ key: m.key, label: BY_KEY.get(m.key)?.label ?? m.key }),
);

/** The most columns a request or saved configuration may list. Junk beyond it is refused, not read. */
export const MAX_REPORT_COLUMNS = 150;

/** What a new report shows — the builder's own starting columns. */
export const DEFAULT_PORTAL_REPORT_COLUMNS: readonly string[] = [
  "spend",
  "impressions",
  "clicks",
  "ctr",
  "cpc",
];

/** The known keys of `keys`, each once, in the order given. Unknown keys are dropped silently. */
export function knownColumnKeys(keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    if ((BY_KEY.has(k) || isKeyResultKey(k)) && !out.includes(k)) out.push(k);
  }
  return out;
}

/** The `portalReportCatalog` op's answer. Static, so built once; `source` never leaves the server. */
export const PORTAL_REPORT_CATALOG: {
  breakdowns: CatalogBreakdown[];
  columns: CatalogColumn[];
  defaults: string[];
} = {
  breakdowns: PORTAL_REPORT_BREAKDOWNS.map(({ key, label, group, hint }) => ({
    key,
    label,
    group,
    hint,
  })),
  columns: PORTAL_REPORT_COLUMNS.flatMap(({ key, label, group, kind, hint, notFor }) => {
    const column = { key, label, group, kind, hint, notFor };
    const standIn = Object.values(KEY_RESULT_COLUMNS).find((c) => c.after === key);
    return standIn ? [column, standIn.column] : [column];
  }),
  defaults: [...DEFAULT_PORTAL_REPORT_COLUMNS],
};
