import { fmtCurrency, fmtNumber } from "@/lib/format";
import { usd2 } from "@/portal/format";
import type { ReportColumn, ReportConfig } from "@/portal/report-schedule";
import type { PortalReport, PortalReportMetrics } from "./portal-report";

/**
 * A scheduled portal report as an email: the figures in a table, and a button to the same report
 * in the portal, where the CSV and PDF exports live.
 *
 * Rendered here rather than in the Base44 function that sends it: this is where the report is
 * typed, and the function then forwards finished HTML it neither builds nor parses. Every figure
 * is a field `buildRows` returned — client-facing, already marked up day by day — and the two
 * derived columns are the same arithmetic the portal's `withRatios` does, so the email and the
 * page show the same numbers for the same window.
 */

const APP_NAME = "DOT Analytics";
/** Rows shown before the email points at the portal for the rest. */
export const EMAIL_ROW_LIMIT = 25;

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const finite = (n: number): number => (Number.isFinite(n) ? n : 0);
const money0 = (n: number) => fmtCurrency(finite(n), "USD", 0);
const count = (n: number) => fmtNumber(Math.round(finite(n)));
const pct2 = (n: number) => `${finite(n).toFixed(2)}%`;

/** Labels and formats match `METRIC_CATALOG` in the portal's `src/lib/metrics.js`. */
const COLUMNS: Record<ReportColumn, { label: string; cell: (m: PortalReportMetrics) => string }> = {
  spend: { label: "Spend", cell: (m) => money0(m.spend) },
  impressions: { label: "Impressions", cell: (m) => count(m.impressions) },
  clicks: { label: "Clicks", cell: (m) => count(m.clicks) },
  ctr: { label: "CTR", cell: (m) => pct2(m.ctr) },
  cpc: { label: "CPC", cell: (m) => usd2(finite(m.cpc)) },
  cpm: { label: "CPM", cell: (m) => usd2(finite(m.cpm)) },
  reach: { label: "Reach", cell: (m) => count(m.reach) },
  conversions: { label: "Conversions", cell: (m) => count(m.conversions) },
  revenue: { label: "Revenue", cell: (m) => money0(m.revenue) },
  roas: { label: "ROAS", cell: (m) => `${finite(m.roas).toFixed(2)}x` },
  registrations: { label: "Registrations", cell: (m) => count(m.registrations) },
  deposits: { label: "Deposits", cell: (m) => count(m.deposits) },
  costPerConv: {
    label: "Cost / conv",
    cell: (m) => usd2(m.conversions > 0 ? m.spend / m.conversions : 0),
  },
  convRate: {
    label: "Conv. rate",
    cell: (m) => pct2(m.clicks > 0 ? (m.conversions / m.clicks) * 100 : 0),
  },
};

/** "2 Jun 2026" — the window is calendar dates, so it is formatted as one, in UTC. */
const day = (ymd: string): string =>
  new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

export const windowLabel = (since: string, until: string): string =>
  since === until ? day(since) : `${day(since)} – ${day(until)}`;

export interface ReportEmailInput {
  /** The schedule's name, as its owner typed it. */
  name: string;
  /** Who set the schedule up: a name, else their address. */
  ownerName: string;
  /** The report's brands, in words. */
  brandLabel: string;
  periodLabel: string;
  /** "every Monday at 09:00 (Europe/Berlin)". */
  cadence: string;
  config: ReportConfig;
  report: PortalReport;
  /** The same report, opened in the portal. */
  link: string;
  /** The Reports page, where the owner manages the schedule. */
  manageLink: string;
}

const th = (s: string, align: "left" | "right") =>
  `<th style="padding:8px 10px;border-bottom:2px solid #e3e3ec;text-align:${align};font:600 11px Arial,sans-serif;color:#6b6b80;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">${s}</th>`;
const td = (s: string, align: "left" | "right", strong = false) =>
  `<td style="padding:8px 10px;border-bottom:1px solid #eeeef4;text-align:${align};font:${strong ? "600 " : ""}13px Arial,sans-serif;color:#1f1f29;white-space:nowrap">${s}</td>`;

export function renderReportEmail(input: ReportEmailInput): { subject: string; html: string } {
  const { config, report } = input;
  const cols = config.columns.map((key) => COLUMNS[key]);
  const showPeriod = config.granularity !== "range";
  const dates = windowLabel(report.range.since, report.range.until);
  const subject = `${input.name} · ${dates}`;

  const head = [
    th(config.breakdown === "campaign" ? "Campaign" : "Brand", "left"),
    ...(showPeriod ? [th("Period", "left")] : []),
    ...cols.map((c) => th(c.label, "right")),
  ].join("");

  const shown = report.rows.slice(0, EMAIL_ROW_LIMIT);
  const body = shown
    .map(
      (r) =>
        `<tr>${[
          td(esc(r.label), "left"),
          ...(showPeriod ? [td(esc(r.period ?? ""), "left")] : []),
          ...cols.map((c) => td(c.cell(r.metrics), "right")),
        ].join("")}</tr>`,
    )
    .join("");

  // A report of one row has no separate total — that row is the total (`buildRows`).
  const total = report.totals;
  const foot = total
    ? `<tr style="background:#f6f6fa">${[
        td("Total", "left", true),
        ...(showPeriod ? [td(esc(`${report.range.since} → ${report.range.until}`), "left")] : []),
        ...cols.map((c) => td(c.cell(total), "right", true)),
      ].join("")}</tr>`
    : "";

  const table =
    report.rows.length === 0
      ? `<p style="margin:0 0 18px;padding:18px;border:1px dashed #d9d9e3;border-radius:10px;text-align:center;font:14px/1.5 Arial,sans-serif;color:#6b6b80">No delivery in this period.</p>`
      : `<div style="overflow-x:auto;margin:0 0 14px"><table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%"><thead><tr>${head}</tr></thead><tbody>${body}${foot}</tbody></table></div>`;

  const more =
    report.rows.length > shown.length
      ? `<p style="margin:0 0 14px;font:13px/1.5 Arial,sans-serif;color:#6b6b80">Showing ${shown.length} of ${report.rows.length} rows. Open the report to see them all.</p>`
      : "";

  const meta = [
    esc(input.brandLabel),
    `${esc(input.periodLabel)}: ${esc(dates)}`,
    config.breakdown === "campaign" ? "By campaign" : "Total",
    config.granularity === "day" ? "Daily" : config.granularity === "week" ? "Weekly" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const html = [
    `<div style="background:#f3f3f7;padding:24px 12px">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:760px;margin:0 auto;background:#ffffff;border:1px solid #e6e6ee;border-radius:12px">`,
    `<tr><td style="padding:26px 28px">`,
    `<p style="margin:0 0 6px;font:600 11px Arial,sans-serif;color:#6b6b80;letter-spacing:.08em;text-transform:uppercase">${APP_NAME} · Scheduled report</p>`,
    `<h1 style="margin:0 0 6px;font:600 20px/1.3 Arial,sans-serif;color:#1f1f29">${esc(input.name)}</h1>`,
    `<p style="margin:0 0 20px;font:13px/1.5 Arial,sans-serif;color:#6b6b80">${meta}</p>`,
    table,
    more,
    `<p style="margin:20px 0"><a href="${esc(input.link)}" style="display:inline-block;padding:12px 22px;border-radius:8px;background:#2b1a6b;color:#ffffff;font:600 15px Arial,sans-serif;text-decoration:none">Open report</a></p>`,
    `<p style="margin:0 0 6px;font:12px/1.5 Arial,sans-serif;color:#8a8a9c">All money figures are in US dollars. Download the CSV or PDF from the report page.</p>`,
    `<p style="margin:0;font:12px/1.5 Arial,sans-serif;color:#8a8a9c">${esc(input.ownerName)} scheduled this report to arrive ${esc(input.cadence)}, and can change or stop it on the <a href="${esc(input.manageLink)}" style="color:#5b4bb7">Reports page</a>.</p>`,
    `</td></tr></table></div>`,
  ].join("");

  return { subject, html };
}
