import { fmtCurrency, fmtNumber } from "@/lib/format";
import { usd2 } from "@/portal/format";
import { portalColumn } from "@/portal/report-columns";
import type { ReportConfig } from "@/portal/report-schedule";
import type { PortalReport, PortalReportColumn } from "./portal-report";

/**
 * A scheduled portal report as an email: the figures in a table, a button to the same report in
 * the portal, and one that downloads it there as a CSV.
 *
 * Rendered here rather than in the function that sends it: this is where the report is typed, and
 * the function then forwards finished HTML it neither builds nor parses. Every figure is a cell
 * `buildRows` returned — client-facing, already marked up day by day, derived on the server — and
 * the table prints whatever columns and breakdown the report itself says it holds, so the email
 * and the page show the same numbers for the same window.
 */

const APP_NAME = "DOT Analytics";
/** Rows shown before the email points at the portal for the rest. */
export const EMAIL_ROW_LIMIT = 25;

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * One cell as the portal shows it. "—" is a cell with no value: a column the breakdown cannot
 * supply, or a ratio over zero. Money that is a
 * sum (spend, revenue) prints in whole dollars; a cost per or an average, to the cent.
 */
function formatCell(col: PortalReportColumn, v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  switch (col.kind) {
    case "money":
      return portalColumn(col.key)?.source.kind === "derived" ? usd2(v) : fmtCurrency(v, "USD", 0);
    case "int":
      return fmtNumber(Math.round(v));
    case "pct":
      return `${v.toFixed(2)}%`;
    case "multiple":
      return `${v.toFixed(2)}x`;
    case "float":
      return v.toFixed(2);
  }
}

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
  /**
   * `link` again, downloading the report as a formatted Excel spreadsheet as soon as it opens.
   * Base44's mail cannot carry an attachment, and a file stored for every send would hand client
   * figures to anyone holding the URL; behind the portal's sign-in the file is the recipient's own.
   */
  downloadLink: string;
  /** The Reports page, where the owner manages the schedule. */
  manageLink: string;
}

const th = (s: string, align: "left" | "right") =>
  `<th style="padding:8px 10px;border-bottom:2px solid #e3e3ec;text-align:${align};font:600 11px Arial,sans-serif;color:#6b6b80;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">${s}</th>`;
const td = (s: string, align: "left" | "right", strong = false) =>
  `<td style="padding:8px 10px;border-bottom:1px solid #eeeef4;text-align:${align};font:${strong ? "600 " : ""}13px Arial,sans-serif;color:#1f1f29;white-space:nowrap">${s}</td>`;

/** A period label as the page shows it: "2026-10-12 → 2026-10-18" reads "12 Oct 2026 – 18 Oct 2026". */
const periodText = (period: string | null): string => {
  if (!period) return "";
  const [from, to] = period.split(" → ");
  return to ? windowLabel(from, to) : day(from);
};

export function renderReportEmail(input: ReportEmailInput): { subject: string; html: string } {
  const { config, report } = input;
  const cols = report.columns;
  const showPeriod = config.granularity !== "range";
  const dates = windowLabel(report.range.since, report.range.until);
  const subject = `${input.name} · ${dates}`;
  const cells = (metrics: Record<string, number | null>, strong = false) =>
    cols.map((c) => td(formatCell(c, metrics[c.key] ?? null), "right", strong));

  // Sections: a block per row label — its periods, then its own Total — as the client's CSV lays
  // it out. Otherwise one table, a row per label and period.
  const sections = showPeriod ? report.sections : undefined;
  const head = sections
    ? [
        th(config.granularity === "week" ? "Week" : "Date", "left"),
        ...cols.map((c) => th(esc(c.label), "right")),
      ].join("")
    : [
        th(esc(report.dimension.label), "left"),
        ...(showPeriod ? [th("Period", "left")] : []),
        ...cols.map((c) => th(esc(c.label), "right")),
      ].join("");

  const lines: string[] = [];
  let shownSections = 0;
  if (sections) {
    for (const s of sections) {
      if (lines.length >= EMAIL_ROW_LIMIT) break;
      shownSections++;
      lines.push(
        `<tr><td colspan="${cols.length + 1}" style="padding:14px 10px 6px;font:600 13px Arial,sans-serif;color:#2b1a6b">${esc(s.label)}</td></tr>`,
      );
      const own = report.rows
        .filter((r) => r.label === s.label)
        .sort((a, b) => (a.period ?? "").localeCompare(b.period ?? ""));
      for (const r of own)
        lines.push(
          `<tr>${[td(esc(periodText(r.period)), "left"), ...cells(r.metrics)].join("")}</tr>`,
        );
      lines.push(
        `<tr style="background:#f6f6fa">${[td("Total", "left", true), ...cells(s.totals, true)].join("")}</tr>`,
      );
    }
  } else {
    for (const r of report.rows.slice(0, EMAIL_ROW_LIMIT)) {
      lines.push(
        `<tr>${[
          td(esc(r.label), "left"),
          ...(showPeriod ? [td(esc(r.period ?? ""), "left")] : []),
          ...cells(r.metrics),
        ].join("")}</tr>`,
      );
    }
  }

  // A report of one row has no separate total — that row is the total (`buildRows`).
  const total = report.totals;
  const foot = total
    ? `<tr style="background:#eeeef6">${[
        td(sections ? "Overall total" : "Total", "left", true),
        ...(showPeriod && !sections
          ? [td(esc(`${report.range.since} → ${report.range.until}`), "left")]
          : []),
        ...cells(total, true),
      ].join("")}</tr>`
    : "";

  const table =
    report.rows.length === 0
      ? `<p style="margin:0 0 18px;padding:18px;border:1px dashed #d9d9e3;border-radius:10px;text-align:center;font:14px/1.5 Arial,sans-serif;color:#6b6b80">No delivery in this period.</p>`
      : `<div style="overflow-x:auto;margin:0 0 14px"><table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%"><thead><tr>${head}</tr></thead><tbody>${lines.join("")}${foot}</tbody></table></div>`;

  const more = sections
    ? shownSections < sections.length
      ? `<p style="margin:0 0 14px;font:13px/1.5 Arial,sans-serif;color:#6b6b80">Showing ${shownSections} of ${sections.length} sections. Open the report or download the CSV to see them all.</p>`
      : ""
    : report.rows.length > EMAIL_ROW_LIMIT
      ? `<p style="margin:0 0 14px;font:13px/1.5 Arial,sans-serif;color:#6b6b80">Showing ${EMAIL_ROW_LIMIT} of ${report.rows.length} rows. Open the report or download the CSV to see them all.</p>`
      : "";

  // Caveats the report carries: columns this breakdown cannot supply ("—"), a row cap.
  const notes = report.notes
    .map(
      (n) => `<p style="margin:0 0 8px;font:12px/1.5 Arial,sans-serif;color:#6b6b80">${esc(n)}</p>`,
    )
    .join("");

  const meta = [
    esc(input.brandLabel),
    `${esc(input.periodLabel)}: ${esc(dates)}`,
    report.dimension.key === "total" ? "Total" : `By ${esc(report.dimension.label.toLowerCase())}`,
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
    notes,
    `<p style="margin:20px 0"><a href="${esc(input.link)}" style="display:inline-block;padding:12px 22px;border-radius:8px;background:#2b1a6b;color:#ffffff;font:600 15px Arial,sans-serif;text-decoration:none">Open report</a>&nbsp;&nbsp;<a href="${esc(input.downloadLink)}" style="display:inline-block;padding:11px 20px;border-radius:8px;border:1px solid #2b1a6b;background:#ffffff;color:#2b1a6b;font:600 15px Arial,sans-serif;text-decoration:none">Download Excel</a></p>`,
    `<p style="margin:0 0 6px;font:12px/1.5 Arial,sans-serif;color:#8a8a9c">All money figures are in US dollars. Download Excel opens the report in the portal and saves it as a formatted spreadsheet; the CSV and PDF are on the report page.</p>`,
    `<p style="margin:0;font:12px/1.5 Arial,sans-serif;color:#8a8a9c">${esc(input.ownerName)} scheduled this report to arrive ${esc(input.cadence)}, and can change or stop it on the <a href="${esc(input.manageLink)}" style="color:#5b4bb7">Reports page</a>.</p>`,
    `</td></tr></table></div>`,
  ].join("");

  return { subject, html };
}
