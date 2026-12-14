import { convertInsightRow } from "@/lib/fx";
import type { InsightRow } from "./types";

type ActionArr = { action_type: string; value: string }[] | undefined;

/** The conversion action type we treat as "the" conversion by default (revisable; raw is kept). */
export const DEFAULT_CONVERSION_TYPE = "omni_purchase";

export function pickAction(actions: ActionArr, type: string): number {
  if (!actions) return 0;
  return actions
    .filter((a) => a.action_type === type)
    .reduce((sum, a) => sum + (Number(a.value) || 0), 0);
}

const n = (v: unknown): number => (v == null ? 0 : Number(v) || 0);
const sOrNull = (v: unknown): string | null => (v == null ? null : String(v));
const numOrNull = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

export interface NormalizedInsight {
  level: string;
  entityId: string;
  accountId: string;
  date: string;
  spend: number;
  impressions: number;
  reach: number;
  clicks: number;
  inlineLinkClicks: number;
  ctr: number;
  cpc: number;
  cpm: number;
  conversions: number;
  conversionValues: number;
  purchaseRoas: number;
  actions: unknown;
  actionValues: unknown;
  raw: unknown;
  frequency: number | null;
  qualityRanking: string | null;
  engagementRateRanking: string | null;
  conversionRateRanking: string | null;
  estimatedAdRecallRate: number | null;
  uniqueClicks: number | null;
  uniqueCtr: number | null;
  inlinePostEngagement: number | null;
  fullViewImpressions: number | null;
  fullViewReach: number | null;
  /** The account's billing currency every money field above was converted from. */
  sourceCurrency: string;
  /** USD per unit of `sourceCurrency` applied to this row (1 for a USD account). */
  fxRate: number;
  /** Meta's own spend, in `sourceCurrency`. */
  spendLocal: number;
}

/**
 * One merged Meta insight row as an `insights_daily` row, every money figure — the promoted columns
 * and `raw` alike — in USD at `fx.rate` (`src/lib/fx.ts`).
 */
export function normalizeInsightRow(
  metaRow: InsightRow,
  level: string,
  entityId: string,
  accountId: string,
  fx: { currency: string; rate: number },
): NormalizedInsight {
  const row = convertInsightRow(metaRow, fx.rate);
  return {
    level,
    entityId,
    accountId,
    date: row.date_start,
    spend: n(row.spend),
    impressions: n(row.impressions),
    reach: n(row.reach),
    clicks: n(row.clicks),
    inlineLinkClicks: n(row.inline_link_clicks),
    ctr: n(row.ctr),
    cpc: n(row.cpc),
    cpm: n(row.cpm),
    conversions: pickAction(row.actions, DEFAULT_CONVERSION_TYPE),
    conversionValues: pickAction(row.action_values, DEFAULT_CONVERSION_TYPE),
    purchaseRoas: pickAction(row.purchase_roas, DEFAULT_CONVERSION_TYPE),
    actions: row.actions ?? null,
    actionValues: row.action_values ?? null,
    raw: row,
    frequency: numOrNull(row.frequency),
    qualityRanking: sOrNull(row.quality_ranking),
    engagementRateRanking: sOrNull(row.engagement_rate_ranking),
    conversionRateRanking: sOrNull(row.conversion_rate_ranking),
    estimatedAdRecallRate: numOrNull(row.estimated_ad_recall_rate),
    uniqueClicks: numOrNull(row.unique_clicks),
    uniqueCtr: numOrNull(row.unique_ctr),
    inlinePostEngagement: numOrNull(row.inline_post_engagement),
    fullViewImpressions: numOrNull(row.full_view_impressions),
    fullViewReach: numOrNull(row.full_view_reach),
    sourceCurrency: fx.currency,
    fxRate: fx.rate,
    spendLocal: n(metaRow.spend),
  };
}

/**
 * The Meta field each promoted metric column is read from. A pass that did not get a field back —
 * the hourly refresh asks for CORE only, and a group Meta rejects returns nothing — must leave that
 * column as stored instead of nulling it (`syncInsightsRange`).
 */
export const PROMOTED_FIELD = {
  spend: "spend",
  spendLocal: "spend",
  impressions: "impressions",
  reach: "reach",
  clicks: "clicks",
  inlineLinkClicks: "inline_link_clicks",
  ctr: "ctr",
  cpc: "cpc",
  cpm: "cpm",
  conversions: "actions",
  conversionValues: "action_values",
  purchaseRoas: "purchase_roas",
  actions: "actions",
  actionValues: "action_values",
  frequency: "frequency",
  qualityRanking: "quality_ranking",
  engagementRateRanking: "engagement_rate_ranking",
  conversionRateRanking: "conversion_rate_ranking",
  estimatedAdRecallRate: "estimated_ad_recall_rate",
  uniqueClicks: "unique_clicks",
  uniqueCtr: "unique_ctr",
  inlinePostEngagement: "inline_post_engagement",
  fullViewImpressions: "full_view_impressions",
  fullViewReach: "full_view_reach",
} as const satisfies Partial<Record<keyof NormalizedInsight, string>>;

/**
 * A row Meta zeroed (`SPEND_CORRUPTING_METRICS`): no spend and no impressions, yet a CPM, CPC or CTR
 * that can only have been computed from spend, impressions and clicks that were there. A day an ad did
 * not deliver (a late lead credited to it, say) carries no ratios, and a sub-cent day Meta rounds to
 * spend "0" still counts its impressions, so neither matches.
 */
export function isZeroedInsightRow(row: InsightRow): boolean {
  return (
    n(row.spend) === 0 &&
    n(row.impressions) === 0 &&
    (n(row.cpm) > 0 || n(row.cpc) > 0 || n(row.ctr) > 0)
  );
}

/** Map a Graph object id to its insights level. */
export function levelForId(id: string): "account" | "campaign" | "adset" | "ad" {
  if (id.startsWith("act_")) return "account";
  return "campaign"; // jobs pass an explicit level; this is only a fallback
}
