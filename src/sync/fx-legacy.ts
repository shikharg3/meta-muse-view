import { and, asc, eq, isNotNull, isNull, ne, sql, type SQL } from "drizzle-orm";
import { db, schema } from "@/db/client";
import {
  convertInsightRow,
  FxUnavailableError,
  latestUsdRate,
  metaOffset,
  normalizeCurrency,
  scaleMoney,
  usdRates,
  type UsdRate,
} from "@/lib/fx";

const PAGE = 2000;

export interface LegacyFxResult {
  accounts: number;
  insights: number;
  breakdowns: number;
  batches: number;
  /** Rows left unconverted because their day has no rate; retried on the next run. */
  unpriced: number;
}

/**
 * Convert what was stored before ingest converted to USD (`src/lib/fx.ts`): insight and breakdown
 * rows of non-USD accounts still without an `fx_rate`, their CSV uploads' totals, and the account
 * and structure money columns, recomputed from Meta's figures in `raw`.
 *
 * Runs at the start of every refresh cycle, before any sync write: the hourly pass replaces only the
 * fields it fetched, so a row it touched while still unconverted would end up half USD, half local.
 * Idempotent, and a cheap no-op once every row carries its rate.
 */
export async function convertLegacyFx(): Promise<LegacyFxResult> {
  const result: LegacyFxResult = {
    accounts: 0,
    insights: 0,
    breakdowns: 0,
    batches: 0,
    unpriced: 0,
  };
  const foreign = await db
    .select({ id: schema.accounts.id, currency: schema.accounts.currency })
    .from(schema.accounts)
    .where(ne(schema.accounts.currency, "USD"));
  for (const account of foreign) {
    const currency = normalizeCurrency(account.currency);
    if (currency === "USD") continue;
    const insights = await convertInsights(account.id, currency, result);
    const breakdowns = await convertBreakdowns(account.id, currency, result);
    if (insights + breakdowns === 0) continue;
    result.insights += insights;
    result.breakdowns += breakdowns;
    result.batches += await convertBatches(account.id, currency);
    await convertStructure(account.id, currency);
    result.accounts++;
    console.log(
      `[fx] ${account.id}: ${insights} insight + ${breakdowns} breakdown rows converted ${currency}→USD`,
    );
  }
  return result;
}

/** The rates for every day `table` still holds unconverted for the account, or null when none. */
async function pendingRates(
  table: typeof schema.insightsDaily | typeof schema.insightsBreakdownDaily,
  accountId: string,
  currency: string,
): Promise<UsdRate | null> {
  const [span] = await db
    .select({
      from: sql<string | null>`min(${table.date})::text`,
      until: sql<string | null>`max(${table.date})::text`,
    })
    .from(table)
    .where(and(eq(table.accountId, accountId), isNull(table.fxRate)));
  if (!span?.from || !span.until) return null;
  return usdRates(currency, span.from, span.until);
}

/** `usd(date)`, or null for a day without a rate (counted, and left for the next run). */
function rateOrNull(usd: UsdRate, date: string, result: LegacyFxResult): number | null {
  try {
    return usd(date);
  } catch (e) {
    if (!(e instanceof FxUnavailableError)) throw e;
    result.unpriced++;
    return null;
  }
}

async function convertInsights(
  accountId: string,
  currency: string,
  result: LegacyFxResult,
): Promise<number> {
  const t = schema.insightsDaily;
  const usd = await pendingRates(t, accountId, currency);
  if (!usd) return 0;
  let converted = 0;
  let after: SQL | undefined;
  for (;;) {
    const page = await db
      .select({
        level: t.level,
        entityId: t.entityId,
        date: t.date,
        spend: t.spend,
        cpc: t.cpc,
        cpm: t.cpm,
        conversionValues: t.conversionValues,
        actionValues: t.actionValues,
        actionValuesByWindow: t.actionValuesByWindow,
        raw: t.raw,
      })
      .from(t)
      .where(and(eq(t.accountId, accountId), isNull(t.fxRate), after))
      .orderBy(asc(t.date), asc(t.level), asc(t.entityId))
      .limit(PAGE);
    if (!page.length) return converted;
    await db.transaction(async (tx) => {
      for (const r of page) {
        const rate = rateOrNull(usd, r.date, result);
        if (rate === null) continue;
        await tx
          .update(t)
          .set({
            spend: r.spend * rate,
            cpc: r.cpc * rate,
            cpm: r.cpm * rate,
            conversionValues: r.conversionValues * rate,
            actionValues: scaleMoney(r.actionValues, rate),
            actionValuesByWindow: scaleMoney(r.actionValuesByWindow, rate),
            raw: rawInUsd(r.raw, rate),
            sourceCurrency: currency,
            fxRate: rate,
            spendLocal: r.spend,
          })
          .where(
            and(
              eq(t.level, r.level),
              eq(t.entityId, r.entityId),
              eq(t.date, r.date),
              isNull(t.fxRate),
            ),
          );
        converted++;
      }
    });
    const last = page[page.length - 1];
    after = sql`(${t.date}, ${t.level}, ${t.entityId}) > (${last.date}::date, ${last.level}, ${last.entityId})`;
  }
}

async function convertBreakdowns(
  accountId: string,
  currency: string,
  result: LegacyFxResult,
): Promise<number> {
  const t = schema.insightsBreakdownDaily;
  const usd = await pendingRates(t, accountId, currency);
  if (!usd) return 0;
  let converted = 0;
  let after: SQL | undefined;
  for (;;) {
    const page = await db
      .select({
        level: t.level,
        entityId: t.entityId,
        date: t.date,
        breakdownType: t.breakdownType,
        breakdownValue: t.breakdownValue,
        spend: t.spend,
        conversionValues: t.conversionValues,
        raw: t.raw,
      })
      .from(t)
      .where(and(eq(t.accountId, accountId), isNull(t.fxRate), after))
      .orderBy(
        asc(t.date),
        asc(t.level),
        asc(t.entityId),
        asc(t.breakdownType),
        asc(t.breakdownValue),
      )
      .limit(PAGE);
    if (!page.length) return converted;
    await db.transaction(async (tx) => {
      for (const r of page) {
        const rate = rateOrNull(usd, r.date, result);
        if (rate === null) continue;
        await tx
          .update(t)
          .set({
            spend: r.spend * rate,
            conversionValues: r.conversionValues * rate,
            raw: rawInUsd(r.raw, rate),
            sourceCurrency: currency,
            fxRate: rate,
            spendLocal: r.spend,
          })
          .where(
            and(
              eq(t.level, r.level),
              eq(t.entityId, r.entityId),
              eq(t.date, r.date),
              eq(t.breakdownType, r.breakdownType),
              eq(t.breakdownValue, r.breakdownValue),
              isNull(t.fxRate),
            ),
          );
        converted++;
      }
    });
    const last = page[page.length - 1];
    after = sql`(${t.date}, ${t.level}, ${t.entityId}, ${t.breakdownType}, ${t.breakdownValue}) > (${last.date}::date, ${last.level}, ${last.entityId}, ${last.breakdownType}, ${last.breakdownValue})`;
  }
}

function rawInUsd(raw: unknown, rate: number): unknown {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? convertInsightRow(raw as Record<string, unknown>, rate)
    : raw;
}

/**
 * Each CSV upload's total, scaled by the rate its own account-level rows were converted at (they
 * span several days, each at its own rate). An upload whose rows are all superseded keeps its total.
 */
async function convertBatches(accountId: string, currency: string): Promise<number> {
  const t = schema.importBatches;
  const d = schema.insightsDaily;
  const updated = await db
    .update(t)
    .set({
      // Every SET expression reads the old row, so `spend_local` gets the pre-conversion total.
      spend: sql`${t.spend} * r.ratio`,
      spendLocal: sql`${t.spend}`,
      currency,
    })
    .from(
      sql`(
        SELECT b.id, sum(${d.spend}) / sum(${d.spendLocal}) AS ratio
        FROM ${t} b JOIN ${d}
          ON ${d.accountId} = b.account_id AND ${d.level} = 'account'
         AND ${d.date} BETWEEN b.date_from AND b.date_to
        WHERE b.account_id = ${accountId} AND b.spend_local IS NULL AND ${d.fxRate} IS NOT NULL
        GROUP BY b.id
        HAVING sum(${d.spendLocal}) > 0
      ) r`,
    )
    .where(and(eq(t.id, sql`r.id`), isNull(t.spendLocal)))
    .returning({ id: t.id });
  return updated.length;
}

/**
 * The account's balance, spend cap and lifetime figure and its campaigns' budgets and bids, from
 * Meta's own figures in `raw` at today's rate: what the next structure sync would store. CSV
 * accounts have no `raw` and no such figures.
 */
async function convertStructure(accountId: string, currency: string): Promise<void> {
  let rate: number;
  try {
    rate = await latestUsdRate(currency);
  } catch (e) {
    if (!(e instanceof FxUnavailableError)) throw e;
    console.error(`[fx] ${accountId}: ${e.message}; balances and budgets left for the next sync`);
    return;
  }
  const offset = metaOffset(currency);
  const cents = (raw: SQL, field: string) =>
    sql`round(nullif(${raw}->>${field}, '')::numeric / ${offset} * ${rate} * 100)`;

  const a = schema.accounts;
  await db
    .update(a)
    .set({
      amountSpent: cents(sql`${a.raw}`, "amount_spent"),
      balance: cents(sql`${a.raw}`, "balance"),
      // One minor unit is Meta's BLOCKED marker; kept as-is, as `syncAccounts` does.
      spendCap: sql`CASE WHEN ${a.raw}->>'spend_cap' = '1' THEN 1 ELSE ${cents(sql`${a.raw}`, "spend_cap")} END`,
    })
    .where(and(eq(a.id, accountId), isNotNull(a.raw)));

  const c = schema.campaigns;
  await db
    .update(c)
    .set({
      dailyBudget: cents(sql`${c.raw}`, "daily_budget"),
      lifetimeBudget: cents(sql`${c.raw}`, "lifetime_budget"),
      budgetRemaining: cents(sql`${c.raw}`, "budget_remaining"),
    })
    .where(and(eq(c.accountId, accountId), isNotNull(c.raw)));

  const s = schema.adSets;
  await db
    .update(s)
    .set({
      bidAmount: cents(sql`${s.raw}`, "bid_amount"),
      dailyBudget: cents(sql`${s.raw}`, "daily_budget"),
      lifetimeBudget: cents(sql`${s.raw}`, "lifetime_budget"),
      budgetRemaining: cents(sql`${s.raw}`, "budget_remaining"),
    })
    .where(and(eq(s.accountId, accountId), isNotNull(s.raw)));

  const ad = schema.ads;
  await db
    .update(ad)
    .set({ bidAmount: cents(sql`${ad.raw}`, "bid_amount") })
    .where(and(eq(ad.accountId, accountId), isNotNull(ad.raw)));
}
