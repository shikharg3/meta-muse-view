import { fmtCurrency, fmtNumber } from "@/lib/format";
import { usd2 } from "@/portal/format";
import { portalColumn } from "@/portal/report-columns";
import type { ReportConfig } from "@/portal/report-schedule";
import type { PortalReport, PortalReportColumn } from "./portal-report";
import { overallTotals } from "./portal-report-xlsx";

/**
 * A scheduled portal report as an email: the report's totals, and a button that downloads the
 * whole report as an Excel file (`portal-report-xlsx.ts`, stored by the sending function).
 *
 * Totals only, so the email stays small whatever the report holds — every row, section and period
 * is in the file. Rendered here rather than in the function that sends it: this is where the
 * report is typed, and the function only swaps the file's address in for `REPORT_FILE_URL`. Every
 * figure is one `buildRows` returned — client-facing, already marked up day by day — so the email,
 * the file and the page show the same numbers for the same window.
 */

const APP_NAME = "DOT Analytics";

/**
 * Stands in for the Excel file's address until the sending function has stored the file; it
 * replaces every occurrence. Shared with `base44-portal/functions/report-schedules`.
 */
export const REPORT_FILE_URL = "{{report_file_url}}";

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
  /** The Reports page, where the owner manages the schedule. */
  manageLink: string;
}

const label = (s: string) =>
  `<td style="padding:8px 12px 8px 0;border-bottom:1px solid #eeeef4;font:13px Arial,sans-serif;color:#6b6b80">${s}</td>`;
const figure = (s: string) =>
  `<td style="padding:8px 0;border-bottom:1px solid #eeeef4;text-align:right;font:600 13px Arial,sans-serif;color:#1f1f29;white-space:nowrap">${s}</td>`;

/**
 * The email for one send. With rows, it carries a Download Excel button whose address is
 * `REPORT_FILE_URL`; with none there is no file, and the email says nothing was delivered.
 */
export function renderReportEmail(input: ReportEmailInput): { subject: string; html: string } {
  const { config, report } = input;
  const dates = windowLabel(report.range.since, report.range.until);
  const subject = `${input.name} · ${dates}`;
  const empty = report.rows.length === 0;

  // The whole window in one column of figures — a phone shows it without scrolling sideways.
  const totals = overallTotals(report);
  const body = empty
    ? `<p style="margin:0 0 18px;padding:18px;border:1px dashed #d9d9e3;border-radius:10px;text-align:center;font:14px/1.5 Arial,sans-serif;color:#6b6b80">No delivery in this period.</p>`
    : `<p style="margin:0 0 8px;font:600 13px Arial,sans-serif;color:#2b1a6b">Totals</p>` +
      `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:440px;margin:0 0 14px"><tbody>${report.columns
        .map(
          (c: PortalReportColumn) =>
            `<tr>${label(esc(c.label))}${figure(formatCell(c, totals[c.key] ?? null))}</tr>`,
        )
        .join("")}</tbody></table>`;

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

  const download = empty
    ? ""
    : `<p style="margin:20px 0"><a href="${REPORT_FILE_URL}" style="display:inline-block;padding:12px 22px;border-radius:8px;background:#2b1a6b;color:#ffffff;font:600 15px Arial,sans-serif;text-decoration:none">Download Excel</a></p>` +
      `<p style="margin:0 0 6px;font:12px/1.5 Arial,sans-serif;color:#8a8a9c">The Excel file holds the whole report, every row and total.</p>`;

  const html = [
    `<div style="background:#f3f3f7;padding:24px 12px">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e6e6ee;border-radius:12px">`,
    `<tr><td style="padding:26px 28px">`,
    `<p style="margin:0 0 6px;font:600 11px Arial,sans-serif;color:#6b6b80;letter-spacing:.08em;text-transform:uppercase">${APP_NAME} · Scheduled report</p>`,
    `<h1 style="margin:0 0 6px;font:600 20px/1.3 Arial,sans-serif;color:#1f1f29">${esc(input.name)}</h1>`,
    `<p style="margin:0 0 20px;font:13px/1.5 Arial,sans-serif;color:#6b6b80">${meta}</p>`,
    body,
    notes,
    download,
    `<p style="margin:0 0 6px;font:12px/1.5 Arial,sans-serif;color:#8a8a9c">All money figures are in US dollars.</p>`,
    `<p style="margin:0;font:12px/1.5 Arial,sans-serif;color:#8a8a9c">${esc(input.ownerName)} scheduled this report to arrive ${esc(input.cadence)}, and can change or stop it on the <a href="${esc(input.manageLink)}" style="color:#5b4bb7">Reports page</a>.</p>`,
    `</td></tr></table></div>`,
  ].join("");

  return { subject, html };
}
