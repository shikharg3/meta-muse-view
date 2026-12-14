import { expect, test } from "bun:test";
import { INSIGHT_METRICS } from "@/meta/fieldsets";
import {
  convertInsightRow,
  metaOffset,
  minorToUsdCents,
  MONEY_INSIGHT_FIELDS,
  resolveDaily,
} from "./fx";

test("every money-looking insight metric is converted, and every converted name is a real metric", () => {
  const moneyish = INSIGHT_METRICS.filter(
    (m) =>
      /(^|_)spend$|^cost_per_|_cost_per_|^cp[cmp]$|values?$|_bid$/.test(m) &&
      !/roas|_currency$|performance_indicator/.test(m),
  );
  expect(moneyish.filter((m) => !MONEY_INSIGHT_FIELDS.has(m))).toEqual([]);
  expect([...MONEY_INSIGHT_FIELDS].filter((m) => !INSIGHT_METRICS.includes(m))).toEqual([]);
});

test("convertInsightRow scales money, keeps counts, ratios and action identities", () => {
  const row = {
    date_start: "2026-12-01",
    date_stop: "2026-12-01",
    account_id: "123",
    spend: "1000",
    impressions: "5000",
    clicks: "40",
    ctr: "0.8",
    cpc: "25",
    actions: [{ action_type: "omni_purchase", value: "3" }],
    action_values: [{ action_type: "omni_purchase", value: "4500", "7d_click": "4000" }],
    cost_per_action_type: [{ action_type: "omni_purchase", value: "333.33" }],
    purchase_roas: [{ action_type: "omni_purchase", value: "4.5" }],
    marketing_messages_spend: "10",
    marketing_messages_spend_currency: "INR",
  };
  const out = convertInsightRow(row, 0.01);
  expect(Number(out.spend)).toBeCloseTo(10, 10);
  expect(Number(out.cpc)).toBeCloseTo(0.25, 10);
  expect(out.impressions).toBe("5000");
  expect(out.ctr).toBe("0.8");
  expect(out.actions).toEqual(row.actions);
  expect(out.purchase_roas).toEqual(row.purchase_roas);
  expect(out.action_values[0].action_type).toBe("omni_purchase");
  expect(Number(out.action_values[0].value)).toBeCloseTo(45, 10);
  expect(Number(out.action_values[0]["7d_click"])).toBeCloseTo(40, 10);
  expect(Number(out.cost_per_action_type[0].value)).toBeCloseTo(3.3333, 10);
  expect(Number(out.marketing_messages_spend)).toBeCloseTo(0.1, 10);
  expect(out.marketing_messages_spend_currency).toBe("USD");
  // The input is Meta's payload; converting must not rewrite it in place.
  expect(row.spend).toBe("1000");
});

test("minorToUsdCents honours Meta's whole-unit currencies", () => {
  expect(metaOffset("jpy")).toBe(1);
  expect(metaOffset("INR")).toBe(100);
  // ¥15,000 at 0.0067 USD/JPY = $100.50
  expect(minorToUsdCents(15_000, "JPY", 0.0067)).toBe(10_050);
  // ₹9,300.00 (930,000 paise) at 1/93 USD/INR = $100.00
  expect(minorToUsdCents(930_000, "INR", 1 / 93)).toBe(10_000);
  expect(minorToUsdCents(12_345, "USD", 1)).toBe(12_345);
  expect(minorToUsdCents(null, "INR", 0.01)).toBeNull();
});

test("resolveDaily carries the last publication over weekends and settles only what cannot change", () => {
  // Fri 2026-12-04 and Mon 2026-12-07 published; Tue 12-08 not yet.
  const published = new Map([
    ["2026-12-04", 0.0108],
    ["2026-12-07", 0.0109],
  ]);
  const days = resolveDaily(published, "2026-12-05", "2026-12-08");
  expect(days).toEqual([
    { date: "2026-12-05", usdPerUnit: 0.0108, rateDate: "2026-12-04", settled: true },
    { date: "2026-12-06", usdPerUnit: 0.0108, rateDate: "2026-12-04", settled: true },
    { date: "2026-12-07", usdPerUnit: 0.0109, rateDate: "2026-12-07", settled: true },
    // Tuesday's own rate may still be published: usable now, but not cached.
    { date: "2026-12-08", usdPerUnit: 0.0109, rateDate: "2026-12-07", settled: false },
  ]);
});

test("resolveDaily leaves out a day with no publication in the lookback", () => {
  const published = new Map([["2026-11-01", 0.5]]);
  expect(resolveDaily(published, "2026-11-10", "2026-11-10")).toEqual([]);
});
