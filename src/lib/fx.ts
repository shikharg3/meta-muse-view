import { and, eq, gte, lte } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db/client";
import { addDays } from "@/lib/range";

/**
 * Conversion to USD, the one unit every money figure in this database is stored in.
 *
 * Ad accounts bill in their own currency (INR, EUR, AED, JPY…) and Meta reports every figure in it.
 * Summing those across accounts, clients or a portfolio adds unlike units, so ingest converts at the
 * door: insights at the rate of their own day, account balances and budgets at the latest rate. The
 * billing currency stays on `accounts.currency`, and each insight row records the rate it was
 * converted at (`fx_rate`) and Meta's own spend (`spend_local`).
 *
 * Rates are USD per one unit of the currency:
 * - the ECB reference rates (via Frankfurter) for the ~30 currencies the ECB publishes;
 * - the daily open-source currency-api files for every other currency (AED, SAR, PKR, VND…).
 * A day without a publication (weekend, holiday) takes the last rate published before it, as the
 * ECB itself prescribes. A figure with no rate is never stored unconverted: the caller fails and the
 * stored row stays as it was until the next sync.
 */

export class FxUnavailableError extends Error {
  constructor(
    readonly currency: string,
    readonly date: string,
  ) {
    super(`No USD exchange rate for ${currency} on ${date}`);
    this.name = "FxUnavailableError";
  }
}

/** USD per one unit of the currency, for a YYYY-MM-DD day inside the range it was loaded for. */
export type UsdRate = (date: string) => number;

/** Currencies with an ECB reference rate (Frankfurter's list, USD itself excluded). */
const ECB_CURRENCIES = new Set([
  "AUD", "BRL", "CAD", "CHF", "CNY", "CZK", "DKK", "EUR", "GBP", "HKD", "HUF", "IDR", "ILS", "INR",
  "ISK", "JPY", "KRW", "MXN", "MYR", "NOK", "NZD", "PHP", "PLN", "RON", "SEK", "SGD", "THB", "TRY",
  "ZAR",
]); // prettier-ignore

/** The currency-api archive starts here; asking for an earlier day is a guaranteed 404. */
const CURRENCY_API_FIRST_DAY = "2024-03-02";

/** A day carries a rate published at most this many days before it (covers Easter's 4-day gap). */
const LOOKBACK_DAYS = 7;

/** How long an unsettled resolution (today, a weekend in progress) is reused before refetching. */
const RECENT_TTL_MS = 60 * 60_000;

const FETCH_TIMEOUT_MS = 20_000;

/**
 * Currencies Meta counts in whole units rather than hundredths ("offset 1"):
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/currencies
 */
const OFFSET_ONE = new Set([
  "CLP", "COP", "CRC", "HUF", "ISK", "IDR", "JPY", "KRW", "PYG", "TWD", "VND",
]); // prettier-ignore

export const normalizeCurrency = (currency: string | null | undefined): string =>
  (currency ?? "").trim().toUpperCase() || "USD";

/** Meta minor units per major unit of the currency. */
export const metaOffset = (currency: string): number =>
  OFFSET_ONE.has(normalizeCurrency(currency)) ? 1 : 100;

/**
 * A Meta minor-unit amount (balances, spend caps, budgets, bids) in the account currency, as USD
 * cents — the unit those columns are stored in, so every reader's `/ 100` stays right.
 */
export function minorToUsdCents(
  value: number | null,
  currency: string,
  usdPerUnit: number,
): number | null {
  if (value === null) return null;
  return Math.round((value / metaOffset(currency)) * usdPerUnit * 100);
}

/**
 * Insight fields denominated in the account currency (major units). Ratios (`*_roas`), rates and
 * counts are not money and are left alone. `fx.test.ts` checks every money-looking name in
 * `INSIGHT_METRICS` is listed here, so a metric added there cannot slip through unconverted.
 */
export const MONEY_INSIGHT_FIELDS: ReadonlySet<string> = new Set([
  "action_values",
  "auction_bid",
  "auction_max_competitor_bid",
  "average_purchases_conversion_value",
  "catalog_segment_value",
  "conversion_values",
  "converted_product_app_custom_event_fb_mobile_purchase_value",
  "converted_product_offline_purchase_value",
  "converted_product_omni_purchase_values",
  "converted_product_value",
  "converted_product_website_pixel_purchase_value",
  "converted_promoted_product_app_custom_event_fb_mobile_purchase_value",
  "converted_promoted_product_offline_purchase_value",
  "converted_promoted_product_omni_purchase_values",
  "converted_promoted_product_value",
  "converted_promoted_product_website_pixel_purchase_value",
  "cost_per_15_sec_video_view",
  "cost_per_2_sec_continuous_video_view",
  "cost_per_6_sec_video_view",
  "cost_per_action_type",
  "cost_per_ad_click",
  "cost_per_conversion",
  "cost_per_conversion_lead",
  "cost_per_dda_countby_convs",
  "cost_per_estimated_ad_recallers",
  "cost_per_inline_link_click",
  "cost_per_inline_post_engagement",
  "cost_per_message_delivered",
  "cost_per_objective_result",
  "cost_per_one_thousand_ad_impression",
  "cost_per_outbound_click",
  "cost_per_result",
  "cost_per_thruplay",
  "cost_per_unique_action_type",
  "cost_per_unique_click",
  "cost_per_unique_conversion",
  "cost_per_unique_inline_link_click",
  "cost_per_unique_outbound_click",
  "cpc",
  "cpm",
  "cpp",
  "marketing_messages_cost_per_delivered",
  "marketing_messages_cost_per_link_btn_click",
  "marketing_messages_spend",
  "marketing_messages_website_purchase_values",
  "social_spend",
  "spend",
  "wish_bid",
]);

function scaleScalar(v: unknown, rate: number): unknown {
  if (typeof v === "number") return v * rate;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))
    return String(Number(v) * rate);
  return v;
}

/**
 * One entry of an action list (`{action_type, value, "7d_click": …}`): every figure scales, the
 * identifying `action_*` / `*_id` keys do not.
 */
function scaleStat(item: unknown, rate: number): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item))
    out[k] = k.startsWith("action_") || k.endsWith("_id") ? v : scaleScalar(v, rate);
  return out;
}

/** A money value as Meta shapes it: a numeric string, or a list of per-action stats. */
export function scaleMoney(v: unknown, rate: number): unknown {
  return Array.isArray(v) ? v.map((item) => scaleStat(item, rate)) : scaleScalar(v, rate);
}

/** An insight row (Meta's shape) with every money field in USD. */
export function convertInsightRow<T extends Record<string, unknown>>(row: T, rate: number): T {
  if (rate === 1) return row;
  const out: Record<string, unknown> = { ...row };
  for (const k of Object.keys(out))
    if (MONEY_INSIGHT_FIELDS.has(k)) out[k] = scaleMoney(out[k], rate);
  if (out.marketing_messages_spend_currency != null) out.marketing_messages_spend_currency = "USD";
  return out as T;
}

export interface DailyRate {
  date: string;
  usdPerUnit: number;
  /** The publication day the rate comes from (earlier than `date` on weekends and holidays). */
  rateDate: string;
  /** True when no later publication can change it — only these are cached in `fx_rates`. */
  settled: boolean;
}

function eachDay(from: string, until: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= until; d = addDays(d, 1)) out.push(d);
  return out;
}

/**
 * Every calendar day of [from, until] that has a rate, from the publications in `published`
 * (day -> USD per unit). A day without its own publication takes the latest one in the
 * `LOOKBACK_DAYS` before it; a day with none is left out. Pure.
 */
export function resolveDaily(
  published: ReadonlyMap<string, number>,
  from: string,
  until: string,
): DailyRate[] {
  const latest = [...published.keys()].sort().at(-1);
  const out: DailyRate[] = [];
  for (const date of eachDay(from, until)) {
    for (let back = 0; back < LOOKBACK_DAYS; back++) {
      const rateDate = addDays(date, -back);
      const usdPerUnit = published.get(rateDate);
      if (usdPerUnit === undefined) continue;
      // A published day is final; a gap day is final once something was published after it.
      const settled = back === 0 || (latest !== undefined && latest > date);
      out.push({ date, usdPerUnit, rateDate, settled });
      break;
    }
  }
  return out;
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`FX source answered ${res.status} for ${url}`);
  return res.json();
}

const Frankfurter = z.object({ rates: z.record(z.record(z.number())) });

/** ECB reference rates, one request for the whole range. Frankfurter quotes units per USD. */
async function fetchEcb(currency: string, from: string, until: string) {
  const body = await getJson(
    `https://api.frankfurter.dev/v1/${from}..${until}?base=USD&symbols=${currency}`,
  );
  const rates = new Map<string, number>();
  if (body === null) return rates; // nothing published in the range
  for (const [day, quote] of Object.entries(Frankfurter.parse(body).rates)) {
    const perUsd = quote[currency];
    if (perUsd && perUsd > 0) rates.set(day, 1 / perUsd);
  }
  return rates;
}

const CurrencyApi = z.object({ usd: z.record(z.number()) });

/**
 * One currency-api file per day, every currency in it; the Pages mirror covers a CDN outage. Only
 * the given days are fetched — the source publishes daily, so there is no range request to make.
 */
async function fetchCurrencyApi(currency: string, wanted: string[]) {
  const code = currency.toLowerCase();
  const days = wanted.filter((d) => d >= CURRENCY_API_FIRST_DAY);
  const rates = new Map<string, number>();
  let next = 0;
  const worker = async () => {
    while (next < days.length) {
      const day = days[next++];
      let body: unknown;
      try {
        body = await getJson(
          `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${day}/v1/currencies/usd.min.json`,
        );
      } catch {
        body = await getJson(`https://${day}.currency-api.pages.dev/v1/currencies/usd.min.json`);
      }
      if (body === null) continue; // not published (yet)
      const perUsd = CurrencyApi.parse(body).usd[code];
      if (perUsd && perUsd > 0) rates.set(day, 1 / perUsd);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, days.length) }, worker));
  return rates;
}

/** Unsettled resolutions and unavailable days per currency, reused for `RECENT_TTL_MS`. */
const recent = new Map<string, { at: number; rates: Map<string, number>; absent: Set<string> }>();
/** One fetch per currency and day set in flight, however many accounts ask at once. */
const inflight = new Map<string, Promise<DailyRate[]>>();

/** Resolve the `missing` days (sorted) from the source and cache the settled ones. */
async function fetchAndCache(currency: string, missing: string[]): Promise<DailyRate[]> {
  const ecb = ECB_CURRENCIES.has(currency);
  const from = missing[0];
  const until = missing[missing.length - 1];
  let published: Map<string, number>;
  if (ecb) {
    published = await fetchEcb(currency, addDays(from, -(LOOKBACK_DAYS - 1)), until);
  } else {
    // Each missing day plus the days it could carry a rate over from.
    const wanted = new Set<string>();
    for (const d of missing)
      for (let back = 0; back < LOOKBACK_DAYS; back++) wanted.add(addDays(d, -back));
    published = await fetchCurrencyApi(currency, [...wanted].sort());
  }
  const want = new Set(missing);
  const resolved = resolveDaily(published, from, until).filter((r) => want.has(r.date));
  const settled = resolved.filter((r) => r.settled);
  for (let i = 0; i < settled.length; i += 500) {
    await db
      .insert(schema.fxRates)
      .values(
        settled.slice(i, i + 500).map((r) => ({
          currency,
          date: r.date,
          usdPerUnit: r.usdPerUnit,
          rateDate: r.rateDate,
          source: ecb ? "ecb" : "currency-api",
        })),
      )
      .onConflictDoNothing();
  }
  return resolved;
}

/**
 * The USD rate of `currency` for every day of [since, until]. Cached days come from `fx_rates`; the
 * rest are fetched once. Throws only when the source is unreachable — a day it has no rate for
 * surfaces as `FxUnavailableError` from the returned lookup, so one bad day cannot block the rest.
 */
export async function usdRates(
  currency: string | null | undefined,
  since: string,
  until: string,
): Promise<UsdRate> {
  const cur = normalizeCurrency(currency);
  if (cur === "USD") return () => 1;

  const byDate = new Map<string, number>();
  const cached = await db
    .select({ date: schema.fxRates.date, usdPerUnit: schema.fxRates.usdPerUnit })
    .from(schema.fxRates)
    .where(
      and(
        eq(schema.fxRates.currency, cur),
        gte(schema.fxRates.date, since),
        lte(schema.fxRates.date, until),
      ),
    );
  for (const r of cached) byDate.set(r.date, r.usdPerUnit);

  const missing = eachDay(since, until).filter((d) => !byDate.has(d));
  if (missing.length) {
    const memo = recent.get(cur);
    const fresh =
      memo &&
      Date.now() - memo.at < RECENT_TTL_MS &&
      missing.every((d) => memo.rates.has(d) || memo.absent.has(d));
    if (fresh) {
      for (const d of missing) {
        const rate = memo.rates.get(d);
        if (rate !== undefined) byDate.set(d, rate);
      }
    } else {
      const key = `${cur}:${missing.join(",")}`;
      let pending = inflight.get(key);
      if (!pending) {
        pending = fetchAndCache(cur, missing).finally(() => inflight.delete(key));
        inflight.set(key, pending);
      }
      const resolved = await pending;
      const now = Date.now();
      // Merged into a still-fresh memo, so a backfill's old range and the refresh's recent days do
      // not evict each other.
      const entry =
        memo && now - memo.at < RECENT_TTL_MS
          ? memo
          : { at: now, rates: new Map<string, number>(), absent: new Set<string>() };
      for (const r of resolved) {
        byDate.set(r.date, r.usdPerUnit);
        if (!r.settled) entry.rates.set(r.date, r.usdPerUnit);
      }
      for (const d of missing) if (!byDate.has(d)) entry.absent.add(d);
      recent.set(cur, entry);
    }
  }

  return (date) => {
    const rate = byDate.get(date);
    if (rate === undefined) throw new FxUnavailableError(cur, date);
    return rate;
  };
}

/** Today's USD rate (UTC day), for point-in-time figures: balances, spend caps, budgets, bids. */
export async function latestUsdRate(
  currency: string | null | undefined,
  today = new Date(),
): Promise<number> {
  const day = today.toISOString().slice(0, 10);
  return (await usdRates(currency, day, day))(day);
}
