import { describe, expect, test } from "bun:test";
import { expandKeyResults, keyResultMetric, knownColumnKeys } from "@/portal/report-columns";
import type { PortalScope, ScopedBrand } from "@/portal/scope";
import { assembleReport, campaignGrouping, planReport, type SourceRow } from "./portal-report";

const D1 = "2026-10-12";
const D2 = "2026-10-13";
const D3 = "2026-10-14";

const day = (
  campaignId: string,
  date: string,
  f: { spend?: number; clicks?: number; reach?: number },
): SourceRow => ({
  entityId: campaignId,
  campaignId,
  group: campaignId,
  date,
  spend: f.spend ?? 0,
  impressions: 0,
  reach: f.reach ?? 0,
  clicks: f.clicks ?? 0,
  conversions: 0,
  conversionValues: 0,
  extra: [],
  actions: null,
  actionValues: null,
});

/** Casino ran on the 12th and 14th, Betting on the 13th only. */
const ROWS = [
  day("casino", D1, { spend: 10, clicks: 5, reach: 100 }),
  day("casino", D3, { spend: 20, clicks: 0, reach: 150 }),
  day("betting", D2, { spend: 5, clicks: 1, reach: 30 }),
];

const report = (sections: boolean, rows: SourceRow[] = ROWS) =>
  assembleReport({
    plan: planReport("campaign", ["spend", "clicks", "cpc", "reach"]),
    rows,
    marked: rows,
    labelOf: new Map([
      ["casino", "Casino"],
      ["betting", "Betting"],
      ["paused", "Paused"],
    ]),
    seeds: [],
    periodOf: (date) => date,
    ...(sections ? { fillPeriods: [D1, D2, D3], sections: true } : {}),
  });

describe("sectioned reports", () => {
  test("every section lists every day, a quiet day as zeros with no cost per click", () => {
    const { rows } = report(true);
    const casino = rows.filter((r) => r.label === "Casino");
    expect(casino.map((r) => r.period)).toEqual([D1, D2, D3]);
    expect(casino[1].metrics).toEqual({ spend: 0, clicks: 0, cpc: null, reach: 0 });
    expect(rows.filter((r) => r.label === "Betting")).toHaveLength(3);
  });

  test("a section's total takes its own reach peak and orders by spend", () => {
    const { sections, totals } = report(true);
    expect(sections?.map((s) => s.label)).toEqual(["Casino", "Betting"]);
    // Reach is people: the section's largest day (150), not the days added up (250).
    expect(sections?.[0].totals).toEqual({ spend: 30, clicks: 5, cpc: 6, reach: 150 });
    expect(totals?.spend).toBe(35);
  });

  test("an unsectioned report leaves quiet days out and returns no sections", () => {
    const out = report(false);
    expect(out.rows).toHaveLength(3);
    expect(out.sections).toBeUndefined();
  });

  test("a section with nothing but zeros is left out, rows and all", () => {
    // Meta keeps writing rows for a paused campaign; a block of zeros tells the reader nothing.
    const { rows, sections } = report(true, [...ROWS, day("paused", D2, {})]);
    expect(sections?.map((s) => s.label)).toEqual(["Casino", "Betting"]);
    expect(rows.some((r) => r.label === "Paused")).toBe(false);
  });
});

const brand = (id: string, name: string): ScopedBrand => ({
  id,
  clientId: "owner",
  name,
  pageName: null,
  pageAvatarUrl: null,
  commission: [],
  reportResultMetric: null,
  accountIds: [],
});

const scopeOf = (
  campaigns: Record<string, { brand: string; name: string; group?: string }>,
): PortalScope => ({
  actor: { id: "u", email: "u@example.com", name: null, status: "approved" },
  brands: [brand("bol", "betonline.ag"), brand("wild", "Wild")],
  campaignIds: Object.keys(campaigns),
  aliasOf: new Map(Object.entries(campaigns).map(([id, c]) => [id, c.name])),
  reportGroupOf: new Map(
    Object.entries(campaigns).flatMap(([id, c]) => (c.group ? [[id, c.group]] : [])),
  ),
  brandOf: new Map(Object.entries(campaigns).map(([id, c]) => [id, c.brand])),
  groupOf: new Map(),
  groups: new Map(),
});

describe("campaign groups", () => {
  const scope = scopeOf({
    betting: { brand: "bol", name: "BOL - Website - Betting" },
    bettingCopy: { brand: "bol", name: "bol - website - betting " },
    consideration: { brand: "bol", name: "DIGITAL CONSIDERATION", group: "Digital Campaigns" },
    conversion: { brand: "bol", name: "DIGITAL CONVERSION", group: "Digital Campaigns" },
    wildBetting: { brand: "wild", name: "BOL - Website - Betting" },
  });
  const { groupOf, labelOf, contextOf } = campaignGrouping(scope, "group", scope.campaignIds);

  test("campaigns sharing a name are one group, whatever the case or spacing", () => {
    expect(groupOf.get("betting")).toBe(groupOf.get("bettingCopy"));
  });

  test("an admin's group merges campaigns with different names", () => {
    expect(groupOf.get("consideration")).toBe(groupOf.get("conversion"));
    expect(labelOf.get(groupOf.get("conversion") ?? "")).toBe("Digital Campaigns");
  });

  test("the same name under two brands stays two groups, told apart by brand", () => {
    const bol = groupOf.get("betting") ?? "";
    const wild = groupOf.get("wildBetting") ?? "";
    expect(bol).not.toBe(wild);
    expect([contextOf?.(bol), contextOf?.(wild)]).toEqual(["betonline.ag", "Wild"]);
  });
});

describe("the Key result", () => {
  test("stands in for each chosen metric under its own name, never twice", () => {
    expect(
      expandKeyResults(["spend", "results", "registrations", "cost_per_result"], ["registrations"]),
    ).toEqual(["spend", "registrations", "cost_per_registration"]);
    // Two clients that chose differently: both metrics, rather than one column meaning two things.
    expect(expandKeyResults(["results"], ["deposits", "leads"])).toEqual(["deposits", "leads"]);
  });

  test("saved configurations naming it stay valid, and a retired choice reads as the default", () => {
    expect(knownColumnKeys(["results", "cost_per_result", "nope"])).toEqual([
      "results",
      "cost_per_result",
    ]);
    expect(keyResultMetric("retired_metric")).toBe("deposits");
  });
});
