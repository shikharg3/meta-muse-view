import { and, eq, gte, inArray, isNotNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { addDays, type DateWindow } from "@/lib/range";
import { bucketFor, bucketLabel, type TimeIncrement } from "@/lib/time-increment";
import { currentPortalActor } from "@/portal/context";
import {
  loadCommissions,
  markupRows,
  PORTAL_DEFAULT_COMMISSION,
  type MarkedDayRow,
  type RawDayRow,
} from "@/portal/markup";
import {
  breakdownOf,
  columnLeaves,
  DEFAULT_PORTAL_REPORT_COLUMNS,
  expandKeyResults,
  isDedupedField,
  isStructureBreakdown,
  KEY_RESULT_METRICS,
  keyResultMetric,
  knownColumnKeys,
  portalColumn,
  type ColumnKind,
  type ColumnLeaf,
  type PortalColumnDef,
  type PortalReportBreakdown,
} from "@/portal/report-columns";
import {
  defaultCommissionLookup,
  narrowToPortalBrands,
  portalBrandOf,
  portalBrands,
  portalScope,
  reportGroupName,
  type PortalScope,
} from "@/portal/scope";
import { familyCount, familyValue } from "@/server/agg";

/**
 * The client's report builder.
 *
 * The portal's report page used to assemble its rows in the browser and inflate spend there with a
 * commission rate the page held. Both halves of that are wrong: the rate is the agency's margin,
 * and a table a client can export has to agree with the KPI tiles beside it. So the rows are built
 * here, scoped to the signed-in client's grants and with NO markup input — there is no parameter a
 * customer could set, see or infer their own margin through.
 *
 * Every breakdown follows the same three steps, whatever its rows are:
 *
 * 1. **Read inside the scope.** One query per row source (`readSource`), filtered to the caller's
 *    campaigns in SQL and again in code; an ad set or ad is mapped back to its campaign, a
 *    location/audience/delivery/time segment is read at campaign level only (an account-level row
 *    would mix in other clients). Only the fields the requested columns need are selected.
 * 2. **Mark up each row.** `markupRows` prices every source row — a campaign-day, an ad-day or a
 *    campaign-day's segment — at its campaign's rate for that day, BEFORE anything is summed.
 * 3. **Fold and derive** (`assembleReport`, pure). Rows fold per (group, period); every column is
 *    resolved through the portal catalog (`@/portal/report-columns`), so ratios are re-derived from
 *    the summed, marked-up parts and never averaged.
 */

export type PortalReportGranularity = "range" | "day" | "week";

export interface PortalReportColumn {
  key: string;
  label: string;
  kind: ColumnKind;
}

export interface PortalReportRow {
  /**
   * A brand name, a campaign's client-facing alias, an ad set or ad name, or a segment in words
   * ("Instagram · Reels · iPhone") — never an internal id or Meta campaign name.
   */
  label: string;
  /** null for a whole-range report, the date for `day`, `<from> → <to>` for `week`. */
  period: string | null;
  /**
   * One entry per `PortalReport.columns`; null = no value here — the breakdown cannot supply the
   * column, no row of the report recorded a field it reads, or it is a ratio over zero (a cost per
   * registration with no registrations). Only the first two get a note.
   */
  metrics: Record<string, number | null>;
}

export interface PortalReport {
  /** The requested columns that exist, in request order. */
  columns: PortalReportColumn[];
  /** The row axis, for the first column's header. */
  dimension: { key: PortalReportBreakdown; label: string };
  rows: PortalReportRow[];
  /**
   * The whole report in one row — every row folded together under the same rules — or null when
   * there is at most one row, which already is the total.
   *
   * Computed here rather than by summing `rows` in the browser because the de-duplicated counts do
   * not add up. Reach (and unique clicks, …) in the total is each CAMPAIGN's largest single day,
   * summed, whatever the breakdown — the Overview's Reach tile — so it is the same figure by brand,
   * by ad set or by country; a row keeps its own entity's peaks. Event counts ARE summed from the
   * rows — each row resolves its own Meta action variant (`familyCount`), and re-resolving over the
   * whole report could pick a variant some campaigns never fire and drop their counts.
   */
  totals: Record<string, number | null> | null;
  /**
   * Only when `sections` was asked for on a split (day/week) report: one entry per row label, its
   * whole-window figures folded here for the same reason as `totals`, largest spend first. The rows
   * then hold every period of the window for every label, zero where it had no delivery.
   */
  sections?: PortalReportSection[];
  range: { since: string; until: string; days: number };
  /** Client-facing caveats: columns shown as — and why, a row cap. */
  notes: string[];
}

export interface PortalReportSection {
  /** A `PortalReportRow.label`: the section is every row carrying it. */
  label: string;
  totals: Record<string, number | null>;
}

export interface PortalReportRequest {
  brandIds?: string[];
  campaignIds?: string[];
  breakdown: PortalReportBreakdown;
  granularity: PortalReportGranularity;
  /**
   * Catalog keys. Unknown keys are dropped; none left (or none given) means the defaults. The Key
   * result stand-ins (`results`, `cost_per_result`) become each client's chosen metric.
   */
  columns?: readonly string[];
  /** Lay a split report out by row label: zero-fill every period and return `sections`. */
  sections?: boolean;
}

/** The granularity in the units `bucketFor` already speaks — Meta's `time_increment`. */
const INCREMENT: Record<PortalReportGranularity, TimeIncrement> = {
  range: "all_days",
  day: "1",
  week: "7",
};

/** Rows a report returns at most; the rest still count towards `totals`. */
const MAX_REPORT_ROWS = 2000;

// ── segments: the location, audience, delivery and time breakdowns ────────────────────────────

type SegmentBreakdown = Exclude<
  PortalReportBreakdown,
  "total" | "campaign" | "group" | "adset" | "ad"
>;

/** A Meta token in words: the table's wording, else "some_token" → "Some token". */
function word(table: Record<string, string>, token: string): string {
  if (Object.hasOwn(table, token)) return table[token];
  const spaced = token.replace(/_/g, " ").trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : "Unknown";
}

const PLATFORM: Record<string, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  audience_network: "Audience Network",
  messenger: "Messenger",
  threads: "Threads",
  whatsapp: "WhatsApp",
  oculus: "Meta Quest",
  unknown: "Unknown",
};

/** `platform_position` — the platform part already says which app's feed or stories it is. */
const POSITION: Record<string, string> = {
  feed: "Feed",
  facebook_reels: "Reels",
  facebook_reels_overlay: "Reels overlay",
  facebook_stories: "Stories",
  facebook_profile_feed: "Profile feed",
  facebook_notification: "Notifications",
  instagram_reels: "Reels",
  instagram_stories: "Stories",
  instagram_explore: "Explore",
  instagram_explore_grid_home: "Explore home",
  instagram_profile_feed: "Profile feed",
  instagram_profile_reels: "Profile reels",
  instagram_search: "Search results",
  messenger_inbox: "Inbox",
  messenger_stories: "Stories",
  marketplace: "Marketplace",
  instream_video: "In-stream video",
  video_feeds: "Video feeds",
  search: "Search results",
  right_hand_column: "Right column",
  biz_disco_feed: "Business explore",
  an_classic: "Native, banner & interstitial",
  rewarded_video: "Rewarded video",
  threads_feed: "Feed",
  status: "Status",
  unknown: "Unknown",
};

const IMPRESSION_DEVICE: Record<string, string> = {
  android_smartphone: "Android phone",
  android_tablet: "Android tablet",
  iphone: "iPhone",
  ipad: "iPad",
  ipod: "iPod",
  desktop: "Desktop",
  other: "Other",
  unknown: "Unknown",
};

const DEVICE_PLATFORM: Record<string, string> = {
  mobile_app: "Mobile app",
  mobile_web: "Mobile web",
  desktop: "Desktop",
  unknown: "Unknown",
};

const GENDER: Record<string, string> = { female: "Women", male: "Men", unknown: "Unknown" };

const COUNTRY_NAMES = new Intl.DisplayNames(["en"], { type: "region" });
/** What `Intl` calls a code it has no country for ("Unknown Region"). */
const NO_COUNTRY = COUNTRY_NAMES.of("ZZ");

/** ISO code → English name; Meta's "unknown" → "Unknown"; a code with no name → the code. */
function countryLabel(code: string): string {
  if (code === "" || code.toLowerCase() === "unknown") return "Unknown";
  try {
    const name = COUNTRY_NAMES.of(code.toUpperCase());
    return name && name !== NO_COUNTRY ? name : code;
  } catch {
    return code;
  }
}

const HOUR = /^(\d{2}:\d{2}):\d{2} - (\d{2}:\d{2}):\d{2}$/;

/** "18-24" → 18, "65+" → 65; anything without a leading number ("Unknown") after every age. */
const ageRank = (label: string): number => {
  const n = Number.parseInt(label, 10);
  return Number.isNaN(n) ? 1000 : n;
};

const GENDER_RANK: Record<string, number> = { Women: 0, Men: 1, Unknown: 2 };

interface Segment {
  /** The stored `breakdown_type`. */
  type: string;
  label: (value: string) => string;
  /**
   * A natural row order, from the label, for an axis that has one (hours, age bands): rows sort
   * by it within each period instead of by spend. Lower first.
   */
  rank?: (label: string) => number;
}

/**
 * Where each segment breakdown's rows come from and how a value reads. Read at level 'campaign'
 * only, for the scoped campaigns — the account-level copy of the same rows would mix in every other
 * client on the account. A composite value is stored pipe-joined and shown " · "-joined. Which
 * columns a segment's rows cannot supply is `suppliesLeaf` in `@/portal/report-columns`, shared
 * with the picker.
 */
const SEGMENTS: Record<SegmentBreakdown, Segment> = {
  age: { type: "age", label: (v) => v, rank: ageRank },
  gender: { type: "gender", label: (v) => word(GENDER, v) },
  age_gender: {
    type: "age|gender",
    label: (v) => {
      const [age = "", gender = ""] = v.split("|");
      return `${age} · ${word(GENDER, gender)}`;
    },
    rank: (label) => {
      const [age = "", gender = ""] = label.split(" · ");
      return ageRank(age) * 10 + (GENDER_RANK[gender] ?? 3);
    },
  },
  country: { type: "country", label: countryLabel },
  region: { type: "region", label: (v) => v },
  platform: { type: "publisher_platform", label: (v) => word(PLATFORM, v) },
  placement: {
    type: "publisher_platform|platform_position|impression_device",
    label: (v) => {
      const [platform = "", position = "", device = ""] = v.split("|");
      const parts = [
        word(PLATFORM, platform),
        word(POSITION, position),
        word(IMPRESSION_DEVICE, device),
      ];
      // "unknown|unknown|iphone" reads "Unknown · iPhone", not "Unknown · Unknown · iPhone".
      return parts.filter((p, i) => i === 0 || p !== parts[i - 1]).join(" · ");
    },
  },
  device: { type: "device_platform", label: (v) => word(DEVICE_PLATFORM, v) },
  hour: {
    type: "hourly_stats_aggregated_by_advertiser_time_zone",
    label: (v) => {
      const m = HOUR.exec(v);
      return m ? `${m[1]}–${m[2]}` : v;
    },
    // "07:00–07:59" → 7; an unreadable value after the 24 hours.
    rank: (label) => {
      const n = Number.parseInt(label, 10);
      return Number.isNaN(n) ? 99 : n;
    },
  },
};

// ── the plan: what a column set needs read and folded ─────────────────────────────────────────

/** Fields every source row carries; `rowScalar` reads them by these indices. */
const CORE_FIELDS = [
  "spend",
  "impressions",
  "reach",
  "clicks",
  "conversions",
  "conversion_values",
] as const;

const leafId = (leaf: ColumnLeaf): string => {
  switch (leaf.kind) {
    case "scalar":
      return `s:${leaf.field}`;
    case "event":
      return `${leaf.measure === "count" ? "e" : "ev"}:${leaf.family}`;
    case "action":
      return `a:${leaf.measure}:${leaf.type}`;
  }
};

export interface ReportPlan {
  breakdown: PortalReportBreakdown;
  columns: readonly PortalColumnDef[];
  /** Per column: whether this breakdown can supply it. False answers null. */
  available: readonly boolean[];
  /** Every distinct source the available columns (and the row order, by spend) read. */
  leaves: readonly ColumnLeaf[];
  /** Scalar fields beyond the core six, in `SourceRow.extra` order. */
  extras: readonly string[];
  /** Field → index into `Acc.scalars`: the core six, then `extras`. */
  scalarIndex: ReadonlyMap<string, number>;
  /** `Acc.scalars` indices taking the peak-day convention, one per slot. */
  dedupSlots: readonly number[];
  /** Field → its slot in `dedupSlots`. */
  slotOf: ReadonlyMap<string, number>;
  actions: boolean;
  actionValues: boolean;
  /** Client-facing: which requested columns this breakdown shows as —. */
  notes: string[];
}

/** Two or more labels in words: "A and B", "A, B and C" (past six: "A, B, C and 4 more columns"). */
const labelList = (labels: string[]): string =>
  labels.length <= 6
    ? `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`
    : `${labels.slice(0, 3).join(", ")} and ${labels.length - 3} more columns`;

/** The note for columns shown as —: "The X column isn't recorded <where>, …", or a list's. */
function unrecordedNote(labels: string[], where: string): string[] {
  if (labels.length === 0) return [];
  return labels.length === 1
    ? [`The ${labels[0]} column isn't recorded ${where}, so it shows as —`]
    : [`${labelList(labels)} aren't recorded ${where}, so they show as —`];
}

/** The note for columns whose rows have figures but whose total is — (see `assembleReport`). */
function unrecordedTotalNote(labels: string[]): string[] {
  if (labels.length === 0) return [];
  return labels.length === 1
    ? [`The ${labels[0]} total isn't recorded for these campaigns as a whole, so it shows as —`]
    : [
        `Totals for ${labelList(labels)} aren't recorded for these campaigns as a whole, so they show as —`,
      ];
}

/** The columns to show (unknown keys dropped, defaults when none remain) and what they need. */
export function planReport(
  breakdown: PortalReportBreakdown,
  requested: readonly string[] | undefined,
): ReportPlan {
  const keys = knownColumnKeys(requested ?? []);
  const columns = (keys.length > 0 ? keys : DEFAULT_PORTAL_REPORT_COLUMNS).flatMap(
    (k) => portalColumn(k) ?? [],
  );
  const available = columns.map((c) => !c.notFor.includes(breakdown));

  // Spend always: rows are ordered and capped by it, whatever the columns.
  const byId = new Map<string, ColumnLeaf>([["s:spend", { kind: "scalar", field: "spend" }]]);
  columns.forEach((c, i) => {
    if (available[i]) for (const leaf of columnLeaves(c.key)) byId.set(leafId(leaf), leaf);
  });
  const leaves = [...byId.values()];

  const core: readonly string[] = CORE_FIELDS;
  const extras: string[] = [];
  for (const leaf of leaves) {
    if (leaf.kind === "scalar" && !core.includes(leaf.field)) extras.push(leaf.field);
  }
  const scalarIndex = new Map<string, number>([...core, ...extras].map((f, i) => [f, i]));
  const dedupFields = [...scalarIndex.keys()].filter(
    (f) => isDedupedField(f) && byId.has(`s:${f}`),
  );

  const notes = unrecordedNote(
    columns.filter((_, i) => !available[i]).map((c) => c.label),
    `by ${breakdownOf(breakdown).label.toLowerCase()}`,
  );

  return {
    breakdown,
    columns,
    available,
    leaves,
    extras,
    scalarIndex,
    dedupSlots: dedupFields.map((f) => scalarIndex.get(f) ?? 0),
    slotOf: new Map(dedupFields.map((f, i) => [f, i])),
    actions: leaves.some(
      (l) => (l.kind === "event" || l.kind === "action") && l.measure === "count",
    ),
    actionValues: leaves.some(
      (l) => (l.kind === "event" || l.kind === "action") && l.measure === "value",
    ),
    notes,
  };
}

// ── folding ───────────────────────────────────────────────────────────────────────────────────

/** One of Meta's `actions` / `action_values` entries, exactly as stored. */
export interface ActionEntry {
  action_type: string;
  value: string | number;
}

/**
 * One row as read: a day of one campaign, ad set or ad — or one segment of a campaign-day — in the
 * caller's scope, before markup.
 */
export interface SourceRow extends RawDayRow {
  /** Whose largest day the de-duplicated counts take: the campaign, or the ad set / ad. */
  entityId: string;
  /** What the row is reported under: a brand id, campaign id, ad set or ad id, or a segment label. */
  group: string;
  /**
   * `ReportPlan.extras`, in order, as numbers. null = not stored on this row (a null column or a
   * missing raw key). Meta leaves zero-valued fields out of a row, so null counts as 0 — unless no
   * row of the report has the field at all (see `assembleReport`).
   */
  extra: readonly (number | null)[];
  actions: readonly ActionEntry[] | null;
  actionValues: readonly ActionEntry[] | null;
}

interface Acc {
  /** `ReportPlan.scalarIndex` order, spend marked up. */
  scalars: Float64Array;
  /** entity → date → per-slot sums: what the peak-day convention takes its maximum over. */
  days: Map<string, Map<string, Float64Array>>;
  /** action_type → summed count / value — the inputs `familyCount` / `familyValue` expect. */
  events: Map<string, number>;
  eventValues: Map<string, number>;
}

const newAcc = (plan: ReportPlan): Acc => ({
  scalars: new Float64Array(plan.scalarIndex.size),
  days: new Map(),
  events: new Map(),
  eventValues: new Map(),
});

const num = (v: unknown): number => Number(v) || 0;

/** Scalar `i` of a row, in `ReportPlan.scalarIndex` order, with the marked-up spend. */
function rowScalar(row: SourceRow, spend: number, i: number): number {
  switch (i) {
    case 0:
      return spend;
    case 1:
      return row.impressions;
    case 2:
      return row.reach;
    case 3:
      return row.clicks;
    case 4:
      return row.conversions;
    case 5:
      return row.conversionValues;
    default:
      return row.extra[i - CORE_FIELDS.length] ?? 0;
  }
}

function sumInto(m: Map<string, number>, list: readonly ActionEntry[] | null): void {
  // Zeros are kept: a reported 0 is a real answer and stops `familyCount`'s variant search.
  for (const a of list ?? []) m.set(a.action_type, (m.get(a.action_type) ?? 0) + num(a.value));
}

function fold(acc: Acc, row: SourceRow, spend: number, plan: ReportPlan): void {
  for (let i = 0; i < acc.scalars.length; i++) acc.scalars[i] += rowScalar(row, spend, i);
  foldPeaks(acc, row, plan);
  if (plan.actions) sumInto(acc.events, row.actions);
  if (plan.actionValues) sumInto(acc.eventValues, row.actionValues);
}

/** The de-duplicated slots alone: a row's day, per entity, for the peak-day convention. */
function foldPeaks(acc: Acc, row: SourceRow, plan: ReportPlan): void {
  const slots = plan.dedupSlots.length;
  if (slots === 0) return;
  let byDate = acc.days.get(row.entityId);
  if (!byDate) {
    byDate = new Map();
    acc.days.set(row.entityId, byDate);
  }
  let day = byDate.get(row.date);
  if (!day) {
    day = new Float64Array(slots);
    byDate.set(row.date, day);
  }
  // Spend is never de-duplicated, so the marked-up figure is not needed here.
  for (let k = 0; k < slots; k++) day[k] += rowScalar(row, 0, plan.dedupSlots[k]);
}

/**
 * Each slot's value for the bucket: per entity, its largest single day (a day's rows summed first —
 * a total across segments has several rows per campaign-day), then summed across entities.
 */
function peakSums(acc: Acc, slots: number): Float64Array {
  const out = new Float64Array(slots);
  for (const byDate of acc.days.values()) {
    for (let k = 0; k < slots; k++) {
      let best = 0;
      for (const day of byDate.values()) if (day[k] > best) best = day[k];
      out[k] += best;
    }
  }
  return out;
}

/**
 * Every planned source's value for a bucket, by `leafId`. The de-duplicated ones are the peaks of
 * `people` — the bucket itself, except for a total taken from campaign-level days.
 */
function leafValues(acc: Acc, plan: ReportPlan, people: Acc = acc): Map<string, number> {
  const peaks = peakSums(people, plan.dedupSlots.length);
  const out = new Map<string, number>();
  for (const leaf of plan.leaves) {
    let v: number;
    switch (leaf.kind) {
      case "scalar": {
        const slot = plan.slotOf.get(leaf.field);
        v = slot !== undefined ? peaks[slot] : acc.scalars[plan.scalarIndex.get(leaf.field) ?? -1];
        break;
      }
      case "event":
        v =
          leaf.measure === "count"
            ? familyCount(acc.events, leaf.family)
            : familyValue(acc.eventValues, leaf.family);
        break;
      case "action":
        v = (leaf.measure === "count" ? acc.events : acc.eventValues).get(leaf.type) ?? 0;
        break;
    }
    out.set(leafId(leaf), v ?? 0);
  }
  return out;
}

/**
 * A column's value from a bucket's sources; derived columns from their (memoised) dependencies.
 * A ratio whose denominator is 0 — a cost per registration with no registrations, a CTR with no
 * impressions — is undefined, not free: null, like a ratio over a null dependency.
 */
function cell(
  col: PortalColumnDef,
  leaves: Map<string, number>,
  memo: Map<string, number | null>,
): number | null {
  if (memo.has(col.key)) return memo.get(col.key) ?? null;
  let v: number | null;
  if (col.source.kind === "derived") {
    const deps: Record<string, number> = {};
    let defined = true;
    for (const d of col.source.deps) {
      const dep = portalColumn(d);
      const value = dep ? cell(dep, leaves, memo) : 0;
      if (value === null || (d === col.per && value === 0)) {
        defined = false;
        break;
      }
      deps[d] = value;
    }
    v = defined ? col.source.fn(deps) : null;
  } else {
    v = leaves.get(leafId(col.source)) ?? 0;
  }
  memo.set(col.key, v);
  return v;
}

/** One row's cells: a column `shown` is false for answers null. */
function metricsOf(
  plan: ReportPlan,
  shown: readonly boolean[],
  leaves: Map<string, number>,
): Record<string, number | null> {
  const memo = new Map<string, number | null>();
  const out: Record<string, number | null> = {};
  plan.columns.forEach((c, i) => {
    out[c.key] = shown[i] ? cell(c, leaves, memo) : null;
  });
  return out;
}

export interface AssembleInput {
  plan: ReportPlan;
  /** In scope, each with a labelled group. */
  rows: readonly SourceRow[];
  /** `rows` through `markupRows`, index for index — the ONLY spend this reads. */
  marked: readonly MarkedDayRow[];
  /** Group → label. A row whose group has none is dropped: there is no fallback label. */
  labelOf: ReadonlyMap<string, string>;
  /** Groups reported even with no delivery (named campaigns on a whole-range structure report). */
  seeds: readonly string[];
  periodOf: (date: string) => string | null;
  /**
   * Every period label of the window. Given, each group that has a row gets one for EVERY period —
   * a day without delivery as a zero row, so a section lists each day rather than skipping some.
   */
  fillPeriods?: readonly string[];
  /** Also fold each group over the whole window, for `PortalReport.sections`. */
  sections?: boolean;
  /** What tells two groups with the same label apart (an ad set's campaign alias). */
  contextOf?: (group: string) => string | undefined;
  /**
   * Campaign-level days (`entityId` = the campaign, `extra` in `plan.extras` order) the TOTAL's
   * de-duplicated counts are taken from, when `rows` are not campaign days themselves. Absent =
   * `rows` are campaign days (the Brand and Campaign breakdowns).
   */
  campaignDays?: readonly SourceRow[];
  /** A natural order for the row labels (hours, age bands), lowest first; absent = by spend. */
  rankOf?: (label: string) => number;
}

interface Bucket {
  group: string;
  period: string | null;
  acc: Acc;
}

/**
 * `plan.extras` fields no row of `rows` (that `keep` accepts) stores — none when there is no row to
 * judge by.
 */
function unstoredExtras(
  plan: ReportPlan,
  rows: readonly SourceRow[],
  keep: (row: SourceRow) => boolean = () => true,
): Set<string> {
  const stored = plan.extras.map(() => false);
  let any = false;
  for (const row of rows) {
    if (!keep(row)) continue;
    any = true;
    for (let j = 0; j < stored.length; j++) {
      if ((row.extra[j] ?? null) !== null) stored[j] = true;
    }
  }
  return new Set(any ? plan.extras.filter((_, j) => !stored[j]) : []);
}

/** Per column: whether it reads, directly or through a derived dependency, one of `fields`. */
const readsAny = (plan: ReportPlan, fields: Set<string>): boolean[] =>
  plan.columns.map((c) =>
    columnLeaves(c.key).some((leaf) => leaf.kind === "scalar" && fields.has(leaf.field)),
  );

/**
 * The pure half of `buildRows`: fold marked-up source rows into report rows and totals.
 *
 * A raw field that NO source row of the report carries was never synced for these rows rather
 * than zero, so every column reading it — directly or through a derived dependency — answers null
 * in the rows and the total, with a note. One row carrying it is enough to trust the others' 0:
 * Meta leaves zero-valued fields out of a row.
 *
 * The total's de-duplicated counts (reach, unique clicks, … and everything derived from them) are
 * the same whatever the breakdown: each campaign's largest day, summed — from `campaignDays` when
 * the rows are ad sets, ads or segments. Summing ad-set peaks would count a person reached by two
 * ad sets twice, and a total that moved with the row axis would contradict the Overview. A field
 * the campaign days never carry leaves those totals null, with a note.
 */
export function assembleReport(
  input: AssembleInput,
): Pick<PortalReport, "rows" | "totals" | "notes" | "sections"> {
  const { plan, rows, marked, labelOf } = input;
  const buckets = new Map<string, Bucket>();
  /** NUL joins the key parts: neither a group nor a bucket label can contain it. */
  const bucketAt = (group: string, period: string | null): Bucket => {
    const key = `${group}\u0000${period ?? ""}`;
    let b = buckets.get(key);
    if (!b) {
      b = { group, period, acc: newAcc(plan) };
      buckets.set(key, b);
    }
    return b;
  };
  for (const group of input.seeds) if (labelOf.has(group)) bucketAt(group, null);

  const total = newAcc(plan);
  // A section is one group over every period: an accumulator of its own, so its Total row takes
  // its own peaks (reach) instead of adding daily ones up.
  const sectionAccs = input.sections ? new Map<string, Acc>() : null;
  const labelled = (row: SourceRow): boolean => labelOf.has(row.group);
  rows.forEach((row, i) => {
    if (!labelled(row)) return;
    const spend = marked[i].spend;
    fold(bucketAt(row.group, input.periodOf(row.date)).acc, row, spend, plan);
    fold(total, row, spend, plan);
    if (sectionAccs) {
      let acc = sectionAccs.get(row.group);
      if (!acc) {
        acc = newAcc(plan);
        sectionAccs.set(row.group, acc);
      }
      fold(acc, row, spend, plan);
    }
  });
  if (input.fillPeriods) {
    for (const group of new Set([...buckets.values()].map((b) => b.group))) {
      for (const period of input.fillPeriods) bucketAt(group, period);
    }
  }

  let people = total;
  if (input.campaignDays) {
    people = newAcc(plan);
    for (const day of input.campaignDays) foldPeaks(people, day, plan);
  }

  const rowGaps = readsAny(plan, unstoredExtras(plan, rows, labelled));
  const shown = plan.columns.map((_, i) => plan.available[i] && !rowGaps[i]);
  const totalGaps = input.campaignDays
    ? readsAny(
        plan,
        new Set([...unstoredExtras(plan, input.campaignDays)].filter((f) => plan.slotOf.has(f))),
      )
    : plan.columns.map(() => false);
  const totalShown = shown.map((s, i) => s && !totalGaps[i]);

  // Two ad sets (or ads) under one name read as one: tell them apart by campaign — but only where
  // the campaigns differ, or the suffix would repeat on every copy and tell nothing apart.
  const contextsByLabel = new Map<string, Set<string | undefined>>();
  for (const b of buckets.values()) {
    const label = labelOf.get(b.group) ?? "";
    const contexts = contextsByLabel.get(label) ?? new Set<string | undefined>();
    contexts.add(input.contextOf?.(b.group));
    contextsByLabel.set(label, contexts);
  }
  const labelFor = (group: string): string => {
    const label = labelOf.get(group) ?? "";
    const context =
      (contextsByLabel.get(label)?.size ?? 0) > 1 ? input.contextOf?.(group) : undefined;
    return context ? `${label} · ${context}` : label;
  };

  // Event counts in a total are the sum of its rows' counts, each row having resolved its own Meta
  // variant (see `PortalReport.totals`) — for the whole report and for each section alike.
  const familySums = new Map<string, number>();
  const sectionFamilySums = new Map<string, Map<string, number>>();
  const all = [...buckets.values()].map((b) => {
    const leaves = leafValues(b.acc, plan);
    let ofSection = sectionFamilySums.get(b.group);
    if (sectionAccs && !ofSection) {
      ofSection = new Map();
      sectionFamilySums.set(b.group, ofSection);
    }
    for (const leaf of plan.leaves) {
      if (leaf.kind !== "event") continue;
      const id = leafId(leaf);
      const v = leaves.get(id) ?? 0;
      familySums.set(id, (familySums.get(id) ?? 0) + v);
      ofSection?.set(id, (ofSection.get(id) ?? 0) + v);
    }
    const label = labelFor(b.group);
    return {
      label,
      period: b.period,
      metrics: metricsOf(plan, shown, leaves),
      spend: leaves.get("s:spend") ?? 0,
      rank: input.rankOf?.(label) ?? 0,
    };
  });

  // Chronological first — a split report is read down the time axis — then, within each period,
  // the axis's own order where it has one (hours, age bands), else the biggest spender first, which
  // is the order the campaign table uses.
  const order = (a: (typeof all)[number], b: (typeof all)[number]): number =>
    (a.period ?? "").localeCompare(b.period ?? "") ||
    a.rank - b.rank ||
    b.spend - a.spend ||
    a.label.localeCompare(b.label);
  const kept =
    all.length > MAX_REPORT_ROWS
      ? all.sort((a, b) => b.spend - a.spend).slice(0, MAX_REPORT_ROWS)
      : all;
  kept.sort(order);

  let totals: Record<string, number | null> | null = null;
  if (all.length > 1) {
    const leaves = leafValues(total, plan, people);
    for (const [id, sum] of familySums) leaves.set(id, sum);
    totals = metricsOf(plan, totalShown, leaves);
  }

  // A section whose every figure is 0 or — tells the reader nothing but a column of zeros for each
  // day (Meta keeps writing rows for a paused campaign), so it is left out, rows and all. One with
  // anything at all — a late-attributed registration on a day without spend — stays.
  const silent = new Set<string>();
  const sections = sectionAccs
    ? [...sectionAccs]
        .map(([group, acc]) => {
          const leaves = leafValues(acc, plan);
          for (const [id, sum] of sectionFamilySums.get(group) ?? []) leaves.set(id, sum);
          return {
            label: labelFor(group),
            totals: metricsOf(plan, shown, leaves),
            spend: leaves.get("s:spend") ?? 0,
          };
        })
        .filter((s) => {
          const says = Object.values(s.totals).some((v) => v !== null && v !== 0);
          if (!says) silent.add(s.label);
          return says;
        })
        .sort((a, b) => b.spend - a.spend || a.label.localeCompare(b.label))
        .map(({ label, totals: figures }) => ({ label, totals: figures }))
    : undefined;

  return {
    rows: kept
      .filter((r) => !silent.has(r.label))
      .map(({ label, period, metrics }) => ({ label, period, metrics })),
    totals,
    ...(sections ? { sections } : {}),
    notes: [
      ...unrecordedNote(
        plan.columns.filter((_, i) => plan.available[i] && !shown[i]).map((c) => c.label),
        "for these campaigns",
      ),
      ...(totals
        ? unrecordedTotalNote(
            plan.columns.filter((_, i) => shown[i] && !totalShown[i]).map((c) => c.label),
          )
        : []),
      ...(all.length > MAX_REPORT_ROWS
        ? [
            `Showing the ${MAX_REPORT_ROWS.toLocaleString("en-US")} rows with the most spend out of ${all.length.toLocaleString("en-US")}; the total covers every row`,
          ]
        : []),
    ],
  };
}

// ── reading ───────────────────────────────────────────────────────────────────────────────────

const I = schema.insightsDaily;
const B = schema.insightsBreakdownDaily;
const S = schema.adSets;
const A = schema.ads;

/** Raw fields the sync also keeps as columns. They agree with `raw` on every production row. */
const PROMOTED: Record<string, SQL> = {
  inline_link_clicks: sql`${I.inlineLinkClicks}`,
  unique_clicks: sql`${I.uniqueClicks}`,
  inline_post_engagement: sql`${I.inlinePostEngagement}`,
  full_view_impressions: sql`${I.fullViewImpressions}`,
  full_view_reach: sql`${I.fullViewReach}`,
};

/** jsonb arrives parsed from the driver; tolerate a string anyway rather than read it as empty. */
const json = (v: unknown): unknown => (typeof v === "string" ? JSON.parse(v) : v);

const actionList = (v: unknown): ActionEntry[] | null => {
  const parsed = json(v);
  return Array.isArray(parsed) ? (parsed as ActionEntry[]) : null;
};

/**
 * A raw field's number in either of Meta's shapes: "59", or — the video and outbound families —
 * `[{ action_type: "video_view", value: "528" }]`, whose entries are summed.
 */
function fieldNumber(v: unknown): number {
  if (!Array.isArray(v)) return num(v);
  let sum = 0;
  for (const e of v) if (e && typeof e === "object" && "value" in e) sum += num(e.value);
  return sum;
}

/**
 * Meta writes a zero row for every day an entity existed but did not run — 98% of ad-level rows in
 * production. They change no figure, so they are not read; a group with no delivery is reported
 * only when the caller named it (`seeds`).
 */
const deliveredDaily = or(
  ne(I.spend, 0),
  ne(I.impressions, 0),
  ne(I.clicks, 0),
  ne(I.reach, 0),
  ne(I.conversions, 0),
  ne(I.conversionValues, 0),
  isNotNull(I.actions),
);

interface Source {
  rows: SourceRow[];
  labelOf: Map<string, string>;
  /** Each campaign's live groups, for seeding named campaigns. */
  groupsOf: (campaignId: string) => string[];
  contextOf?: (group: string) => string | undefined;
}

/**
 * `insights_daily` rows at one level, for the entities `entities` selects. `need.extras` is the
 * `SourceRow.extra` layout; a null entry is a slot left null without reading it.
 */
async function dailyRows(
  level: "campaign" | "adset" | "ad",
  entities: SQL,
  w: DateWindow,
  need: {
    actions: boolean;
    actionValues: boolean;
    extras: readonly (string | null)[];
  },
) {
  const rows = await db
    .select({
      entityId: I.entityId,
      date: I.date,
      spend: I.spend,
      impressions: I.impressions,
      reach: I.reach,
      clicks: I.clicks,
      conversions: I.conversions,
      conversionValues: I.conversionValues,
      actions: need.actions ? sql<unknown>`${I.actions}` : sql<unknown>`null`,
      actionValues: need.actionValues ? sql<unknown>`${I.actionValues}` : sql<unknown>`null`,
      // Only the requested raw fields, never the whole blob.
      extra:
        need.extras.length > 0
          ? sql<unknown>`jsonb_build_array(${sql.join(
              need.extras.map((f) =>
                f === null
                  ? sql`null`
                  : Object.hasOwn(PROMOTED, f)
                    ? PROMOTED[f]
                    : sql`${I.raw} -> ${f}::text`,
              ),
              sql`, `,
            )})`
          : sql<unknown>`null`,
    })
    .from(I)
    .where(
      and(eq(I.level, level), entities, gte(I.date, w.since), lte(I.date, w.until), deliveredDaily),
    );
  return rows.map((r) => {
    const extra = json(r.extra);
    return {
      entityId: r.entityId,
      date: r.date,
      spend: num(r.spend),
      impressions: num(r.impressions),
      reach: num(r.reach),
      clicks: num(r.clicks),
      conversions: num(r.conversions),
      conversionValues: num(r.conversionValues),
      extra: Array.isArray(extra)
        ? extra.map((v: unknown) => (v === null || v === undefined ? null : fieldNumber(v)))
        : [],
      actions: actionList(r.actions),
      actionValues: actionList(r.actionValues),
    };
  });
}

/** NUL joins a Campaign group key's parts: neither a brand id nor a name contains it. */
const GROUP_KEY_SEP = "\u0000";

/**
 * Which group each campaign's rows are reported under on the three campaign-level breakdowns, and
 * what each group reads as.
 *
 * - Brand: its portal brand.
 * - Campaign: the campaign itself, labelled with its client-facing name.
 * - Campaign group: its report section (`reportGroupName` — an admin's group, else its name),
 *   within its portal brand. Names are matched trimmed and case-blind, so "Casino" and "casino "
 *   are one section; it reads as the alphabetically first spelling, so the label cannot change
 *   with database order. Two brands' sections of the same name stay apart and are told apart by
 *   brand (`contextOf`) — a client's two brands are two businesses, not one line.
 */
export function campaignGrouping(
  scope: PortalScope,
  breakdown: "total" | "campaign" | "group",
  campaignIds: readonly string[],
): {
  groupOf: Map<string, string>;
  labelOf: Map<string, string>;
  contextOf?: (group: string) => string | undefined;
} {
  const groupOf = new Map<string, string>();
  const labelOf = new Map<string, string>();
  if (breakdown === "total") {
    for (const b of portalBrands(scope)) labelOf.set(b.id, b.name);
    for (const id of campaignIds) {
      const brand = portalBrandOf(scope, id);
      if (brand !== undefined) groupOf.set(id, brand);
    }
    return { groupOf, labelOf };
  }
  if (breakdown === "campaign") {
    for (const id of campaignIds) {
      const alias = scope.aliasOf.get(id);
      if (alias === undefined) continue;
      groupOf.set(id, id);
      labelOf.set(id, alias);
    }
    return { groupOf, labelOf };
  }
  for (const id of campaignIds) {
    const name = reportGroupName(scope, id)?.trim();
    const brand = portalBrandOf(scope, id);
    if (!name || brand === undefined) continue;
    const key = `${brand}${GROUP_KEY_SEP}${name.toLowerCase().replace(/\s+/g, " ")}`;
    groupOf.set(id, key);
    const seen = labelOf.get(key);
    if (seen === undefined || name.localeCompare(seen) < 0) labelOf.set(key, name);
  }
  const brandName = new Map(portalBrands(scope).map((b) => [b.id, b.name]));
  return {
    groupOf,
    labelOf,
    contextOf: (group) => brandName.get(group.slice(0, group.indexOf(GROUP_KEY_SEP))),
  };
}

/**
 * The breakdown's rows for `campaignIds` (already inside the scope), each mapped to its campaign
 * and group, with the labels its groups read as. Every row is checked against the scope again here.
 */
async function readSource(
  scope: PortalScope,
  w: DateWindow,
  campaignIds: string[],
  plan: ReportPlan,
): Promise<Source> {
  const allowed = new Set(campaignIds);
  const breakdown = plan.breakdown;

  if (breakdown === "total" || breakdown === "campaign" || breakdown === "group") {
    const keyOf = campaignGrouping(scope, breakdown, campaignIds);
    const days = await dailyRows("campaign", inArray(I.entityId, campaignIds), w, plan);
    const rows: SourceRow[] = [];
    for (const d of days) {
      const group = allowed.has(d.entityId) ? keyOf.groupOf.get(d.entityId) : undefined;
      if (group !== undefined) rows.push({ ...d, campaignId: d.entityId, group });
    }
    return {
      rows,
      labelOf: keyOf.labelOf,
      groupsOf: (id) => {
        const group = keyOf.groupOf.get(id);
        return group === undefined ? [] : [group];
      },
      contextOf: keyOf.contextOf,
    };
  }

  if (breakdown === "adset" || breakdown === "ad") {
    const isAdSet = breakdown === "adset";
    const [entities, days] = await Promise.all([
      isAdSet
        ? db
            .select({ id: S.id, name: S.name, campaignId: S.campaignId, status: S.effectiveStatus })
            .from(S)
            .where(inArray(S.campaignId, campaignIds))
        : db
            .select({ id: A.id, name: A.name, campaignId: S.campaignId, status: A.effectiveStatus })
            .from(A)
            .innerJoin(S, eq(A.adSetId, S.id))
            .where(inArray(S.campaignId, campaignIds)),
      dailyRows(
        breakdown,
        inArray(
          I.entityId,
          isAdSet
            ? db.select({ id: S.id }).from(S).where(inArray(S.campaignId, campaignIds))
            : db
                .select({ id: A.id })
                .from(A)
                .innerJoin(S, eq(A.adSetId, S.id))
                .where(inArray(S.campaignId, campaignIds)),
        ),
        w,
        plan,
      ),
    ]);
    const campaignOf = new Map<string, string>();
    const labelOf = new Map<string, string>();
    const live = new Map<string, string[]>();
    for (const e of entities) {
      if (!allowed.has(e.campaignId)) continue;
      campaignOf.set(e.id, e.campaignId);
      labelOf.set(e.id, e.name.trim() || (isAdSet ? "Unnamed audience" : "Unnamed ad"));
      // Deleted and archived ones are left out of seeding, as on the campaign page.
      const status = (e.status ?? "").toUpperCase();
      if (status !== "DELETED" && status !== "ARCHIVED") {
        const list = live.get(e.campaignId);
        if (list) list.push(e.id);
        else live.set(e.campaignId, [e.id]);
      }
    }
    const rows: SourceRow[] = [];
    for (const d of days) {
      const campaignId = campaignOf.get(d.entityId);
      if (campaignId !== undefined) rows.push({ ...d, campaignId, group: d.entityId });
    }
    return {
      rows,
      labelOf,
      groupsOf: (id) => live.get(id) ?? [],
      contextOf: (group) => {
        const campaignId = campaignOf.get(group);
        return campaignId === undefined ? undefined : scope.aliasOf.get(campaignId);
      },
    };
  }

  const segment = SEGMENTS[breakdown];
  const found = await db
    .select({
      campaignId: B.entityId,
      date: B.date,
      value: B.breakdownValue,
      spend: B.spend,
      impressions: B.impressions,
      reach: B.reach,
      clicks: B.clicks,
      conversions: B.conversions,
      conversionValues: B.conversionValues,
      actions: plan.actions ? sql<unknown>`${B.raw} -> 'actions'` : sql<unknown>`null`,
      actionValues: plan.actionValues
        ? sql<unknown>`${B.raw} -> 'action_values'`
        : sql<unknown>`null`,
    })
    .from(B)
    .where(
      and(
        eq(B.level, "campaign"),
        eq(B.breakdownType, segment.type),
        inArray(B.entityId, campaignIds),
        gte(B.date, w.since),
        lte(B.date, w.until),
        or(
          ne(B.spend, 0),
          ne(B.impressions, 0),
          ne(B.clicks, 0),
          ne(B.reach, 0),
          ne(B.conversions, 0),
          ne(B.conversionValues, 0),
          sql`(${B.raw} -> 'actions') is not null`,
        ),
      ),
    );
  const labelOf = new Map<string, string>();
  const rows: SourceRow[] = [];
  for (const r of found) {
    if (!allowed.has(r.campaignId)) continue;
    // Grouped by the label, so two stored spellings of one segment are one row.
    const label = segment.label(r.value);
    labelOf.set(label, label);
    rows.push({
      entityId: r.campaignId,
      campaignId: r.campaignId,
      group: label,
      date: r.date,
      spend: num(r.spend),
      impressions: num(r.impressions),
      reach: num(r.reach),
      clicks: num(r.clicks),
      conversions: num(r.conversions),
      conversionValues: num(r.conversionValues),
      extra: [],
      actions: actionList(r.actions),
      actionValues: actionList(r.actionValues),
    });
  }
  return { rows, labelOf, groupsOf: () => [] };
}

/**
 * The scoped campaign days a total's de-duplicated counts are taken from: reach and the requested
 * de-duplicated raw fields only, in `plan.extras` layout (every other slot null, unread).
 */
async function readCampaignDays(
  w: DateWindow,
  campaignIds: string[],
  plan: ReportPlan,
): Promise<SourceRow[]> {
  const allowed = new Set(campaignIds);
  const days = await dailyRows("campaign", inArray(I.entityId, campaignIds), w, {
    actions: false,
    actionValues: false,
    extras: plan.extras.map((f) => (plan.slotOf.has(f) ? f : null)),
  });
  const out: SourceRow[] = [];
  for (const d of days) {
    if (allowed.has(d.entityId)) out.push({ ...d, campaignId: d.entityId, group: d.entityId });
  }
  return out;
}

/**
 * The Key result metrics of the clients behind `campaignIds`, in catalog order: what the Key result
 * stand-ins become (`expandKeyResults`). Never empty, so an empty report still names its columns.
 */
function keyResultsOf(scope: PortalScope, campaignIds: readonly string[]): string[] {
  const stored = new Map(scope.brands.map((b) => [b.id, b.reportResultMetric]));
  const chosen = new Set(
    campaignIds.map((id) => keyResultMetric(stored.get(scope.brandOf.get(id) ?? ""))),
  );
  if (chosen.size === 0) chosen.add(keyResultMetric(null));
  return KEY_RESULT_METRICS.map((m) => m.key).filter((k) => chosen.has(k));
}

/** Every day of the window, as `periodOf` labels it, once each and in order. */
function windowPeriods(w: DateWindow, periodOf: (date: string) => string | null): string[] {
  const out: string[] = [];
  for (let d = w.since; d <= w.until; d = addDays(d, 1)) {
    const p = periodOf(d);
    if (p !== null && out[out.length - 1] !== p) out.push(p);
  }
  return out;
}

/** Build the report for an already-resolved scope, at each campaign's recorded commission. */
export async function buildRows(
  scope: PortalScope,
  w: DateWindow,
  req: PortalReportRequest,
): Promise<PortalReport> {
  // The requested campaigns are a FILTER over the resolved scope, never a lookup: an id the caller
  // has no claim to contributes nothing instead of widening anything. Absent or empty = all of it.
  // A campaign with no brand has no commission rate either, so it is out too.
  const wanted = new Set(req.campaignIds ?? []);
  const campaignIds = scope.campaignIds.filter(
    (id) => (wanted.size === 0 || wanted.has(id)) && scope.brandOf.has(id),
  );

  const plan = planReport(
    req.breakdown,
    expandKeyResults(req.columns ?? [], keyResultsOf(scope, campaignIds)),
  );
  const shell = {
    columns: plan.columns.map(({ key, label, kind }) => ({ key, label, kind })),
    dimension: { key: req.breakdown, label: breakdownOf(req.breakdown).label },
    range: { since: w.since, until: w.until, days: w.days },
  };
  // Sections lay a split report out by label; over the whole range each label is one row already.
  const sections = req.sections === true && req.granularity !== "range";
  if (campaignIds.length === 0) {
    return {
      ...shell,
      rows: [],
      totals: null,
      ...(sections ? { sections: [] } : {}),
      notes: plan.notes,
    };
  }

  // The total's de-duplicated counts always come from campaign days (`assembleReport`). The
  // campaign-level breakdowns read campaign days anyway; the others read them once more, selecting
  // only the de-duplicated fields.
  const fromCampaignDays =
    req.breakdown !== "total" &&
    req.breakdown !== "campaign" &&
    req.breakdown !== "group" &&
    plan.dedupSlots.length > 0;

  const [source, commissions, campaignDays] = await Promise.all([
    readSource(scope, w, campaignIds, plan),
    loadCommissions(campaignIds),
    fromCampaignDays ? readCampaignDays(w, campaignIds, plan) : Promise.resolve(undefined),
  ]);
  const marked = markupRows(
    source.rows,
    commissions,
    defaultCommissionLookup(scope, PORTAL_DEFAULT_COMMISSION),
  );

  // Zero rows exist only for groups the caller NAMED, on a structure breakdown over the whole
  // range. Asking about a specific campaign and getting nothing back reads as a failure rather than
  // as an answer, so its zeroes are the answer; a report nobody filtered is not a question about
  // specific campaigns. A split report seeds nothing — there is no question a day with no delivery
  // answers — and a segment has no list of members to seed from. A SECTIONED split report is the
  // exception: each section lists every period, a quiet day as a zero row (`fillPeriods`).
  const seeds =
    wanted.size > 0 && req.granularity === "range" && isStructureBreakdown(req.breakdown)
      ? [...new Set(campaignIds.flatMap(source.groupsOf))]
      : [];

  const periods = new Map<string, string | null>();
  const periodOf = (date: string): string | null => {
    if (req.granularity === "range") return null;
    let p = periods.get(date);
    if (p === undefined) {
      p = bucketLabel(bucketFor(date, w.since, w.until, INCREMENT[req.granularity]));
      periods.set(date, p);
    }
    return p;
  };

  const assembled = assembleReport({
    plan,
    rows: source.rows,
    marked,
    labelOf: source.labelOf,
    seeds,
    periodOf,
    ...(sections ? { fillPeriods: windowPeriods(w, periodOf), sections: true } : {}),
    contextOf: source.contextOf,
    campaignDays,
    rankOf: isStructureBreakdown(req.breakdown)
      ? undefined
      : SEGMENTS[req.breakdown as SegmentBreakdown].rank,
  });
  return {
    ...shell,
    ...assembled,
    ...(sections && !assembled.sections ? { sections: [] } : {}),
    notes: [...plan.notes, ...assembled.notes],
  };
}

/** The signed-in client's own report, over their own brands, at their own commission rates. */
export async function fetchPortalReport(
  w: DateWindow,
  req: PortalReportRequest,
): Promise<PortalReport> {
  const scope = narrowToPortalBrands(await portalScope(currentPortalActor()), req.brandIds);
  return buildRows(scope, w, req);
}
