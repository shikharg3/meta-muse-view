import { eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { FxUnavailableError, latestUsdRate, minorToUsdCents, normalizeCurrency } from "@/lib/fx";
import type { GraphNode, InsightsClient } from "@/meta/types";
import { NODE_FIELDS } from "@/meta/fieldsets";
import {
  loadExclusions,
  matchesExcludedName,
  registerExclusions,
  type ExclusionKind,
} from "../exclusions";

const now = () => new Date();
const str = (v: unknown): string | null => (v == null ? null : String(v));
const reqStr = (v: unknown, fallback: string): string => (v == null ? fallback : String(v));
/** Numeric coercion that preserves 0 (Meta money fields are integer cents as strings). */
const big = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
/** A Meta minor-unit amount in the account currency, as the USD cents it is stored in. */
type ToUsdCents = (v: unknown) => number | null;
const usdCentsAt =
  (currency: string, rate: number): ToUsdCents =>
  (v) =>
    minorToUsdCents(big(v), currency, rate);
const ts = (v: unknown): Date | null => {
  if (v == null) return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};
const jsonOf = (v: unknown): unknown => (v == null ? null : v);
const creativeId = (a: GraphNode): string | null =>
  a.creative && typeof a.creative === "object" ? str((a.creative as GraphNode).id) : null;

/** Common columns shared by structure tables (status/effective_status/raw/synced_at). */
function meta(node: GraphNode) {
  return {
    status: str(node.status),
    effectiveStatus: str(node.effective_status),
    raw: node,
    syncedAt: now(),
  };
}

export async function syncStructure(client: InsightsClient, accountId: string): Promise<void> {
  // Budgets and bids arrive in the account currency's minor units; they are stored as USD cents at
  // today's rate (`raw` keeps Meta's figures). No rate fails the account before any Meta call.
  const [account] = await db
    .select({ currency: schema.accounts.currency })
    .from(schema.accounts)
    .where(eq(schema.accounts.id, accountId));
  const currency = normalizeCurrency(account?.currency);
  const usdCents = usdCentsAt(currency, await latestUsdRate(currency));
  // Full field sets (the client drops fields this token can't read); everything lands in `raw`.
  // Heavy nodes are paged smaller so Meta doesn't 500 with "reduce the amount of data".
  const campaigns = await client.getChildren(accountId, "campaigns", NODE_FIELDS.campaign, {
    limit: 100,
  });
  // Excluded campaigns are refused here, at the only door their structure can come through, and
  // their ids are recorded so the insight/breakdown/activity filters — which see ids and no names —
  // can refuse them too. See `src/sync/exclusions.ts`.
  const excluded = await loadExclusions();
  const refused: { id: string; kind: ExclusionKind; reason: string }[] = [];
  const drop = (node: GraphNode, kind: ExclusionKind, parentExcluded: boolean): boolean => {
    const id = String(node.id);
    if (excluded[id]) return true;
    if (!parentExcluded && !matchesExcludedName(str(node.name))) return false;
    refused.push({ id, kind, reason: parentExcluded ? "parent" : "name" });
    excluded[id] = kind;
    return true;
  };

  for (const c of campaigns) {
    if (drop(c, "campaign", false)) continue;
    const vals = {
      id: String(c.id),
      accountId,
      name: reqStr(c.name, String(c.id)),
      objective: str(c.objective),
      dailyBudget: usdCents(c.daily_budget),
      lifetimeBudget: usdCents(c.lifetime_budget),
      budgetRemaining: usdCents(c.budget_remaining),
      bidStrategy: str(c.bid_strategy),
      buyingType: str(c.buying_type),
      startTime: ts(c.start_time),
      stopTime: ts(c.stop_time),
      createdTime: ts(c.created_time),
      updatedTime: ts(c.updated_time),
      specialAdCategories: jsonOf(c.special_ad_categories),
      promotedObject: jsonOf(c.promoted_object),
      ...meta(c),
    };
    await db
      .insert(schema.campaigns)
      .values(vals)
      .onConflictDoUpdate({ target: schema.campaigns.id, set: vals });
  }

  const adsets = await client.getChildren(accountId, "adsets", NODE_FIELDS.adset, { limit: 50 });
  for (const s of adsets) {
    // Parentage first, then the ad set's own name: "KyloPeptides" sitting under a differently-named
    // campaign is exactly what parentage alone would let through.
    if (drop(s, "adset", Boolean(excluded[reqStr(s.campaign_id, "")]))) continue;
    const vals = {
      id: String(s.id),
      accountId,
      campaignId: reqStr(s.campaign_id, ""),
      name: reqStr(s.name, String(s.id)),
      optimizationGoal: str(s.optimization_goal),
      billingEvent: str(s.billing_event),
      bidAmount: usdCents(s.bid_amount),
      bidStrategy: str(s.bid_strategy),
      dailyBudget: usdCents(s.daily_budget),
      lifetimeBudget: usdCents(s.lifetime_budget),
      budgetRemaining: usdCents(s.budget_remaining),
      startTime: ts(s.start_time),
      endTime: ts(s.end_time),
      createdTime: ts(s.created_time),
      updatedTime: ts(s.updated_time),
      destinationType: str(s.destination_type),
      promotedObject: jsonOf(s.promoted_object),
      targeting: jsonOf(s.targeting),
      attributionSpec: jsonOf(s.attribution_spec),
      ...meta(s),
    };
    await db
      .insert(schema.adSets)
      .values(vals)
      .onConflictDoUpdate({ target: schema.adSets.id, set: vals });
  }

  const ads = await client.getChildren(accountId, "ads", NODE_FIELDS.ad, { limit: 100 });
  for (const a of ads) {
    // The ad payload carries `campaign_id` as well as `adset_id`, so an ad is judged against both
    // its parents rather than relying on the order these three loops happen to run in.
    const orphaned =
      Boolean(excluded[reqStr(a.campaign_id, "")]) || Boolean(excluded[reqStr(a.adset_id, "")]);
    if (drop(a, "ad", orphaned)) continue;
    const vals = {
      id: String(a.id),
      accountId,
      adSetId: reqStr(a.adset_id, ""),
      name: reqStr(a.name, String(a.id)),
      creativeId: creativeId(a),
      bidAmount: usdCents(a.bid_amount),
      createdTime: ts(a.created_time),
      updatedTime: ts(a.updated_time),
      trackingSpecs: jsonOf(a.tracking_specs),
      conversionSpecs: jsonOf(a.conversion_specs),
      previewShareableLink: str(a.preview_shareable_link),
      ...meta(a),
    };
    await db
      .insert(schema.ads)
      .values(vals)
      .onConflictDoUpdate({ target: schema.ads.id, set: vals });
  }

  if (refused.length) {
    await registerExclusions(refused);
    console.log(`[structure] ${accountId}: refused ${refused.length} excluded node(s)`);
  }
}

/**
 * Enumerate the ad accounts assigned to this client's system user and upsert them. Returns each id
 * with the BM that owns it, when Meta exposes `business` — the input `resolveOwners` decides by.
 */
export async function syncAccounts(
  client: InsightsClient,
): Promise<{ id: string; businessId: string | null }[]> {
  const accts = await client.getAccounts();
  const seen: { id: string; businessId: string | null }[] = [];
  const rates = new Map<string, number | null>();
  for (const a of accts) {
    const id = String(a.id);
    const business = (a.business ?? null) as { id?: unknown; name?: unknown } | null;
    seen.push({ id, businessId: business ? str(business.id) : null });
    const currency = normalizeCurrency(str(a.currency));
    if (!rates.has(currency)) {
      try {
        rates.set(currency, await latestUsdRate(currency));
      } catch (e) {
        // One currency without a rate must not stop every other account in the BM from listing.
        if (!(e instanceof FxUnavailableError)) throw e;
        console.error(`[structure] ${e.message}; its accounts keep their stored balances`);
        rates.set(currency, null);
      }
    }
    const rate = rates.get(currency) ?? null;
    const usdCents = rate === null ? null : usdCentsAt(currency, rate);
    const spendCap = big(a.spend_cap);
    const vals = {
      id,
      name: reqStr(a.name, id),
      currency,
      status: str(a.account_status),
      // Money as USD cents. Without a rate the columns are left out, so the stored figures stand.
      ...(usdCents && {
        amountSpent: usdCents(a.amount_spent),
        balance: usdCents(a.balance),
        // A cap of exactly one minor unit is how Meta marks a BLOCKED account (`canDeliver`, the
        // agent's `funding`), in any currency; converted, it would read as an ordinary tiny cap.
        spendCap: spendCap === 1 ? 1 : usdCents(spendCap),
      }),
      timezoneName: str(a.timezone_name),
      disableReason: big(a.disable_reason),
      businessId: business ? str(business.id) : null,
      businessName: business ? str(business.name) : null,
      createdTime: ts(a.created_time),
      raw: a,
      syncedAt: now(),
    };
    await db
      .insert(schema.accounts)
      .values(vals)
      .onConflictDoUpdate({ target: schema.accounts.id, set: vals });
  }
  // Meta is the system of record: an account it now enumerates (the token gained access) stops
  // being a CSV import. Dropping its upload records releases the import guards, so the refresh and
  // backfill take it over and replace the imported rows with Meta's own.
  if (seen.length)
    await db.delete(schema.importBatches).where(
      inArray(
        schema.importBatches.accountId,
        seen.map((a) => a.id),
      ),
    );
  return seen;
}
