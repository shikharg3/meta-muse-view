import { strToU8, zipSync } from "fflate";
import type { ColumnKind } from "@/portal/report-columns";
import type { ReportConfig } from "@/portal/report-schedule";
import type { PortalReport, PortalReportColumn, PortalReportRow } from "./portal-report";

/**
 * A portal report as an .xlsx file, for the scheduled email's download link.
 *
 * A port of the app's `src/lib/reportXlsx.js` (the Reports page's Excel button), cell for cell:
 * navy section titles, pale blue headers and totals, real dates and numbers carrying their formats,
 * frozen header. The two must stay in step — a client comparing the emailed file with the one they
 * download themselves should find the same sheet. The SpreadsheetML is written by hand and zipped
 * with fflate, as there.
 */

const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// The client's palette.
const NAVY = "FF17365D";
const HEADER_BLUE = "FFDCE6F1";
const TOTAL_BLUE = "FFE7EFF8";
const WHITE = "FFFFFFFF";
const GREY = "FF808080";

// Excel's built-in formats where it has one (2 = 0.00, 3 = #,##0, 10 = 0.00%); the rest are
// declared in styles.xml. A kind the table does not know falls back to int.
const CUSTOM_FORMATS: readonly (readonly [number, string])[] = [
  [164, "$#,##0.00"],
  [165, '0.00"x"'],
  [166, "mmm d, yyyy"],
];
const KIND_FORMATS: Record<ColumnKind, number> = {
  money: 164,
  int: 3,
  pct: 10,
  float: 2,
  multiple: 165,
};
const KINDS = Object.keys(KIND_FORMATS) as ColumnKind[];
const DATE_FORMAT = 166;
/** Characters "mmm d, yyyy" takes at most ("Sep 30, 2026"), for sizing the date column. */
const DATE_CHARS = 12;

const TITLE_HEIGHT = 27;
const HEADER_HEIGHT = 24;
const TOTAL_HEIGHT = 23;

/** A column `chars` wide as Excel's Column Width box shows it (cell padding included). */
const fileWidth = (chars: number) => Math.trunc(((chars * 7 + 5) / 7) * 256) / 256;

const isFigure = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
// Characters XML 1.0 cannot carry at all; a label holding one would make the whole file unreadable.
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const esc = (v: unknown) =>
  String(v ?? "")
    .replace(NOT_XML, "")
    .replace(/[&<>"]/g, (c) => ENTITIES[c] ?? c);

/** An inline string cell's `<is>`. Excel reads `_x0041_` as an escaped "A", so a literal one is escaped. */
function inlineText(text: string): string {
  const t = esc(text).replace(/_(x[0-9A-Fa-f]{4}_)/g, "_x005F_$1");
  return `<is><t${/^\s|\s$/.test(t) ? ' xml:space="preserve"' : ""}>${t}</t></is>`;
}

/** "A" for column 0, "AB" for 27. */
function columnName(i: number): string {
  let name = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

const EXCEL_EPOCH = Date.UTC(1899, 11, 30);

/** Excel's serial day for "2026-10-12", or null when the period is not a single day (a week). */
function excelDate(period: string | null | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(period ?? ""));
  return m
    ? (Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - EXCEL_EPOCH) / 86_400_000
    : null;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const DATE = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** "Oct 12, 2026" for "2026-10-12"; anything else as it came. */
const formatDate = (ymd: string) =>
  YMD.test(ymd) ? DATE.format(new Date(`${ymd}T00:00:00Z`)) : ymd;

/** A day "Oct 12, 2026", a week "Oct 12, 2026 – Oct 18, 2026". */
const formatPeriod = (period: string | null | undefined) =>
  String(period ?? "")
    .split(" → ")
    .map(formatDate)
    .join(" – ");

/** The brands in a title, as the app's `brandNames` words them: "Acme, Beta" or "Acme +2 more". */
export function brandTitle(names: readonly string[]): string {
  if (names.length === 0) return "No brands";
  if (names.length <= 2) return names.join(", ");
  return `${names[0]} +${names.length - 1} more`;
}

interface XfOptions {
  bold?: boolean;
  color?: string | null;
  fill?: string | null;
  numFmt?: number;
  h?: "left" | "right" | null;
  middle?: boolean;
  indent?: number;
}

/** The workbook's cell formats, registered as the sheet asks for them. Every font is Calibri 11. */
function styleSheet() {
  const fonts: string[] = [];
  // Excel requires these two fills first, whatever the workbook uses.
  const fills = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
  ];
  const xfs: string[] = [];
  const add = (list: string[], xml: string) => {
    const i = list.indexOf(xml);
    return i >= 0 ? i : list.push(xml) - 1;
  };

  const xf = ({
    bold = false,
    color = null,
    fill = null,
    numFmt = 0,
    h = null,
    middle = false,
    indent = 0,
  }: XfOptions = {}): number => {
    const fontId = add(
      fonts,
      `<font>${bold ? "<b/>" : ""}<sz val="11"/>${color ? `<color rgb="${color}"/>` : ""}<name val="Calibri"/><family val="2"/></font>`,
    );
    const fillId = fill
      ? add(
          fills,
          `<fill><patternFill patternType="solid"><fgColor rgb="${fill}"/><bgColor indexed="64"/></patternFill></fill>`,
        )
      : 0;
    const align = `${h ? ` horizontal="${h}"` : ""}${middle ? ' vertical="center"' : ""}${indent ? ` indent="${indent}"` : ""}`;
    return add(
      xfs,
      `<xf numFmtId="${numFmt}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0"${numFmt ? ' applyNumberFormat="1"' : ""}${
        fontId ? ' applyFont="1"' : ""
      }${fillId ? ' applyFill="1"' : ""}${align ? ` applyAlignment="1"><alignment${align}/></xf>` : "/>"}`,
    );
  };
  xf(); // 0: what an unstyled cell uses

  const xml = () =>
    `${XML_HEAD}<styleSheet xmlns="${MAIN_NS}">` +
    `<numFmts count="${CUSTOM_FORMATS.length}">${CUSTOM_FORMATS.map(
      ([id, code]) => `<numFmt numFmtId="${id}" formatCode="${esc(code)}"/>`,
    ).join("")}</numFmts>` +
    `<fonts count="${fonts.length}">${fonts.join("")}</fonts>` +
    `<fills count="${fills.length}">${fills.join("")}</fills>` +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    "</styleSheet>";

  return { xf, xml };
}

type RowStyles = Record<ColumnKind | "text" | "date" | "none", number>;

/** The cell formats one kind of row needs: its label, a date, a figure per kind, a missing figure. */
function rowStyles(xf: (o?: XfOptions) => number, tone: XfOptions): RowStyles {
  const styles = {
    text: xf({ ...tone, h: "left" }),
    date: xf({ ...tone, numFmt: DATE_FORMAT, h: "left" }),
    // Not recorded for this row: —, never a zero, greyed and aligned with the figures.
    none: xf({ ...tone, color: GREY, h: "right" }),
  } as RowStyles;
  for (const kind of KINDS) styles[kind] = xf({ ...tone, numFmt: KIND_FORMATS[kind] });
  return styles;
}

/** A cell: text, a number, or styled but empty. `chars` overrides its width for column sizing. */
interface Cell {
  s: number;
  text?: string;
  num?: number;
  chars?: number;
}

/** `{ label, totals, rows }` per section; rows chronological. */
function reportBlocks(report: PortalReport) {
  const byLabel = new Map<string, PortalReportRow[]>();
  for (const r of report.rows) {
    const list = byLabel.get(r.label);
    if (list) list.push(r);
    else byLabel.set(r.label, [r]);
  }
  // ISO periods (a week starts with its first day) sort chronologically as strings.
  const byPeriod = (a: PortalReportRow, b: PortalReportRow) =>
    String(a.period ?? "").localeCompare(String(b.period ?? ""));
  return (report.sections ?? []).map((s) => ({
    label: s.label,
    totals: s.totals ?? {},
    rows: (byLabel.get(s.label) ?? []).sort(byPeriod),
  }));
}

/** The whole report in one row: the server's totals, or the only row when there is just one. */
export const overallTotals = (report: PortalReport): Record<string, number | null> =>
  report.totals ?? (report.rows.length === 1 ? (report.rows[0]?.metrics ?? {}) : {});

export interface ReportXlsxInput {
  report: PortalReport;
  config: Pick<ReportConfig, "granularity" | "layout">;
  /** The report's brand names, in its own order — the table layout's title names them. */
  brandNames: readonly string[];
}

/**
 * A generated report as the bytes of an .xlsx file, in its configuration's layout. Days are real
 * dates and figures real numbers with their formats; a figure the row does not record is the text —.
 */
export function reportXlsx({ report, config, brandNames }: ReportXlsxInput): Uint8Array {
  const columns: PortalReportColumn[] = report.columns;
  const sectioned =
    config.layout === "sections" &&
    config.granularity !== "range" &&
    Array.isArray(report.sections);
  const showPeriod = !sectioned && config.granularity !== "range";
  const lead = showPeriod ? 2 : 1; // text columns before the figures
  const width = lead + columns.length;
  const names = Array.from({ length: width }, (_, i) => columnName(i));
  const last = names[width - 1];

  const { xf, xml: stylesXml } = styleSheet();
  const titleStyle = xf({
    bold: true,
    color: WHITE,
    fill: NAVY,
    h: "left",
    middle: true,
    indent: 1,
  });
  const headText = xf({ bold: true, color: NAVY, fill: HEADER_BLUE, h: "left", middle: true });
  const headFigure = xf({ bold: true, color: NAVY, fill: HEADER_BLUE, h: "right", middle: true });
  const body = rowStyles(xf, {});
  const total = rowStyles(xf, { bold: true, fill: TOTAL_BLUE, middle: true });
  const overall = rowStyles(xf, { bold: true, fill: HEADER_BLUE, middle: true });

  const sheetRows: string[] = [];
  const merges: string[] = [];
  /** Longest text in each text column, for its width. Titles span the sheet, so they do not count. */
  const longest = new Array<number>(lead).fill(0);
  let r = 0;

  const row = (cells: Cell[], height = 0) => {
    r += 1;
    let xml = `<row r="${r}"${height ? ` ht="${height}" customHeight="1"` : ""}>`;
    cells.forEach((c, i) => {
      const ref = `${names[i]}${r}`;
      if (c.num !== undefined) xml += `<c r="${ref}" s="${c.s}"><v>${c.num}</v></c>`;
      else if (c.text != null && c.text !== "")
        xml += `<c r="${ref}" s="${c.s}" t="inlineStr">${inlineText(c.text)}</c>`;
      else xml += `<c r="${ref}" s="${c.s}"/>`;
      if (i < lead) longest[i] = Math.max(longest[i] ?? 0, c.chars ?? String(c.text ?? "").length);
    });
    sheetRows.push(`${xml}</row>`);
  };

  // A title fills its row: every cell under the merge carries the fill, not just the first.
  const title = (text: string) => {
    const fillers = Array.from({ length: width - 1 }, (): Cell => ({ s: titleStyle, chars: 0 }));
    row([{ s: titleStyle, text, chars: 0 }, ...fillers], TITLE_HEIGHT);
    if (width > 1) merges.push(`A${r}:${last}${r}`);
  };

  const header = (texts: string[]) =>
    row(
      [...texts, ...columns.map((c) => c.label)].map((text, i) => ({
        s: i < lead ? headText : headFigure,
        text,
      })),
      HEADER_HEIGHT,
    );

  const figures = (metrics: Record<string, number | null> | undefined, st: RowStyles): Cell[] =>
    columns.map((c) => {
      const v = metrics?.[c.key];
      if (!isFigure(v)) return { s: st.none, text: "—" };
      const kind: ColumnKind = c.kind in KIND_FORMATS ? c.kind : "int";
      // Excel's 0.00% multiplies by 100, so a percentage is stored as the fraction it is.
      return { s: st[kind], num: kind === "int" ? Math.round(v) : kind === "pct" ? v / 100 : v };
    });

  const period = (p: string | null | undefined, st: RowStyles): Cell => {
    const serial = excelDate(p);
    return serial === null
      ? { s: st.text, text: formatPeriod(p) }
      : { s: st.date, num: serial, chars: DATE_CHARS };
  };

  if (sectioned) {
    const periodHead = config.granularity === "week" ? "Week" : "Date";
    for (const block of reportBlocks(report)) {
      title(block.label);
      header([periodHead]);
      for (const b of block.rows) row([period(b.period, body), ...figures(b.metrics, body)]);
      row([{ s: total.text, text: "Total" }, ...figures(block.totals, total)], TOTAL_HEIGHT);
      r += 2; // two empty rows before the next block, as in the client's sheet
    }
    title("OVERALL TOTAL — ALL CAMPAIGNS");
    row(
      [{ s: overall.text, text: "Overall Total" }, ...figures(overallTotals(report), overall)],
      TOTAL_HEIGHT,
    );
  } else {
    const span = formatPeriod(`${report.range.since} → ${report.range.until}`);
    title(`${brandTitle(brandNames)} · ${span}`);
    header([report.dimension.label || "Brand", ...(showPeriod ? ["Period"] : [])]);
    for (const b of report.rows) {
      row([
        { s: body.text, text: b.label },
        ...(showPeriod ? [period(b.period, body)] : []),
        ...figures(b.metrics, body),
      ]);
    }
    if (report.totals) {
      row(
        [
          { s: total.text, text: "Total" },
          ...(showPeriod ? [{ s: total.text, text: span }] : []),
          ...figures(report.totals, total),
        ],
        TOTAL_HEIGHT,
      );
    }
  }

  // The label column fits its longest entry within reason; a week's Period column holds
  // "Oct 12, 2026 – Oct 18, 2026", so it is sized by its text too. Figures fit their header.
  const widths = [
    Math.min(60, Math.max(23, (longest[0] ?? 0) + 2)),
    ...(showPeriod ? [Math.min(60, Math.max(16, (longest[1] ?? 0) + 2))] : []),
    ...columns.map((c) => Math.max(16, String(c.label ?? "").length + 4)),
  ];

  const sheet =
    `${XML_HEAD}<worksheet xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
    `<dimension ref="A1:${last}${Math.max(r, 1)}"/>` +
    // The first title and header stay in view while the rest scrolls.
    '<sheetViews><sheetView tabSelected="1" workbookViewId="0">' +
    '<pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/>' +
    '<selection pane="bottomLeft" activeCell="A3" sqref="A3"/>' +
    "</sheetView></sheetViews>" +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${fileWidth(w)}" customWidth="1"/>`).join("")}</cols>` +
    `<sheetData>${sheetRows.join("")}</sheetData>` +
    (merges.length
      ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>`
      : "") +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
    "</worksheet>";

  return zipSync(
    {
      "[Content_Types].xml": strToU8(
        `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
          "</Types>",
      ),
      "_rels/.rels": strToU8(
        `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}">` +
          `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/>` +
          "</Relationships>",
      ),
      "xl/workbook.xml": strToU8(
        `${XML_HEAD}<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
          '<bookViews><workbookView activeTab="0"/></bookViews>' +
          '<sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets>' +
          "</workbook>",
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}">` +
          `<Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/>` +
          `<Relationship Id="rId2" Type="${REL_NS}/styles" Target="styles.xml"/>` +
          "</Relationships>",
      ),
      "xl/styles.xml": strToU8(stylesXml()),
      "xl/worksheets/sheet1.xml": strToU8(sheet),
    },
    { level: 6 },
  );
}
