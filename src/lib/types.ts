import type { ClientEvent, EventCount } from "@/server/agg";

export type AccountStatus = "ACTIVE" | "PAUSED" | "DISABLED" | "PENDING";
export type CampaignObjective =
  | "CONVERSIONS"
  | "TRAFFIC"
  | "REACH"
  | "VIDEO_VIEWS"
  | "APP_INSTALLS"
  | "LEAD_GEN"
  | "BRAND_AWARENESS";
export type CampaignStatus = "ACTIVE" | "PAUSED" | "LEARNING" | "COMPLETED";
/**
 * Meta's `effective_status` for an ad: whether it is actually delivering, and if not, why. An ad
 * left switched on still reads ACTIVE in its own `status` after Meta disapproves it or its
 * campaign is paused — the one thing an operator looking at an ad needs to know.
 */
export type AdStatus =
  | CampaignStatus
  | "DISAPPROVED"
  | "WITH_ISSUES"
  | "PENDING_REVIEW"
  | "IN_PROCESS"
  | "PREAPPROVED"
  | "PENDING_BILLING_INFO"
  | "CAMPAIGN_PAUSED"
  | "ADSET_PAUSED"
  | "ARCHIVED"
  | "DELETED";

export interface AdAccount {
  id: string;
  name: string;
  /** Unit of every money field on this record — always "USD" (ingestion converts to USD). */
  currency: string;
  /** The account's Meta billing currency (e.g. "INR"). A fact about the account, not a unit. */
  billingCurrency: string;
  status: AccountStatus;
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
  revenue: number;
  ctr: number;
  cpc: number;
  cpm: number;
  roas: number;
  reach: number;
  spark: number[];
  /** Objective-aware "Results" total (leads/purchases/etc.) across the account. */
  results: number;
  resultLabel: string;
  /** Human disable_reason + best-known disabled date; both null unless the account is disabled. */
  disableReason: string | null;
  disabledSince: string | null;
  /** Most recent structure/insights sync for this account (ISO), null if never synced. */
  lastChecked: string | null;
}
export interface Ad {
  id: string;
  name: string;
  status: AdStatus;
  spend: number;
  impressions: number;
  clicks: number;
  ctr: number;
  cpc: number;
  cpm: number;
  /** Busiest single day of reach in the window, as every other level reports it — not unique reach. */
  reach: number;
  roas: number;
  conversions: number;
  /** Objective-dependent "Results" count (e.g. purchases, leads, link clicks). */
  results: number;
  resultLabel: string;
  /**
   * Every conversion and engagement the ad drove in the window (Leads, Registrations, Purchases…),
   * de-duplicated the way reports and the assistant count them. Only the ad-set drill-down
   * (`getAdSetAds`) carries it; ads in the campaign list omit it to stay light.
   */
  events?: ClientEvent[];
  format: "Image" | "Video" | "Carousel" | "Collection";
  thumbHue: number;
  thumbnailUrl?: string | null;
}
export interface AdSet {
  id: string;
  name: string;
  status: CampaignStatus;
  spend: number;
  ctr: number;
  roas: number;
  results: number;
  resultLabel: string;
  audience: string;
  frequency: number;
  /** Total ads in this ad set. `ads` is loaded on demand (drill-down), so it may be empty. */
  adCount: number;
  /**
   * Every event family the ad set fired (count > 0, busiest first), de-duplicated like `Ad.events`,
   * so projects and clients can show Registrations and cost per registration without drilling into
   * ads. Counts only: the campaign list reads per-type action sums, which carry no values.
   */
  events?: EventCount[];
  ads: Ad[];
}
export interface Campaign {
  id: string;
  name: string;
  status: CampaignStatus;
  objective: CampaignObjective;
  accountId: string;
  accountName: string;
  spend: number;
  impressions: number;
  /** Clicks and reach for the window — the numerator/denominator behind CTR, CPC and frequency. */
  clicks: number;
  reach: number;
  conversions: number;
  ctr: number;
  cpc: number;
  cpm: number;
  roas: number;
  frequency: number;
  results: number;
  resultLabel: string;
  /** The campaign's conversion events — see `AdSet.events`. */
  events?: EventCount[];
  adSets: AdSet[];
}
export interface BreakdownRow {
  label: string;
  spend: number;
  conversions: number;
  roas: number;
}
export interface Kpis {
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
  revenue: number;
  reach: number;
  ctr: number;
  cpc: number;
  cpm: number;
  roas: number;
}
export interface TrendPoint {
  date: string;
  spend: number;
  conversions: number;
  revenue: number;
  impressions: number;
  clicks: number;
  reach: number;
}
/** Percent change vs the preceding window of equal length; null = no baseline. */
export interface KpiDeltas {
  spend: number | null;
  revenue: number | null;
  roas: number | null;
  ctr: number | null;
  conversions: number | null;
  impressions: number | null;
  cpc: number | null;
  cpm: number | null;
  reach: number | null;
}
