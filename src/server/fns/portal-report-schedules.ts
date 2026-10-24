import { and, eq, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db/client";
import { wallClock } from "@/lib/berlin-time";
import {
  cadenceLabel,
  isDue,
  PERIOD_FOR_CADENCE,
  PERIOD_LABELS,
  periodWindow,
  reportConfig,
  type ScheduleTiming,
} from "@/portal/report-schedule";
import { portalBrands, portalScope, type PortalScope } from "@/portal/scope";
import { recordAppEvents } from "./app-events";
import { buildRows } from "./portal-report";
import { renderReportEmail } from "./portal-report-email";
import { reportXlsx } from "./portal-report-xlsx";
import { brandLabel, reportCoverage } from "./portal-saved-reports";

/**
 * The scheduled-report sweep, in two halves either side of Base44's `SendEmail`.
 *
 * The VPS cannot send email and Base44 cannot read the figures, so the clock and the mail live in
 * Base44 — an hourly workflow runs the `report-schedules` backend function — and the reports are
 * built here:
 *
 *   workflow ─▶ report-schedules ──staff token──▶ POST /api/v1/report-schedules/claim
 *                 │                                 (claims due schedules, builds each report and
 *                 │                                  its Excel file, returns finished emails)
 *                 ├─ UploadFile (the .xlsx), then SendEmail, one per recipient
 *                 └──────────────staff token──▶ POST /api/v1/report-schedules/settle
 *                                                   (records what was delivered)
 *
 * An owner's "Send now" takes the same path for one schedule (`…/send-now`, `sendScheduleNow`).
 *
 * At most once, never twice: a schedule's day is claimed (`last_run_date`) BEFORE its report is
 * built, in one conditional UPDATE, so overlapping or repeated sweeps cannot both send it. A send
 * that fails after the claim is reported on the schedule (`last_status` / `last_note`), not
 * retried into a duplicate.
 *
 * The owner is checked again at every send, from scratch: they must still be an approved login
 * whose scope holds the report's brands (`reportCoverage`, strict), and the report holds only what
 * they can see. The recipients are whatever addresses the owner typed — anyone they choose to
 * share their own figures with.
 */

export interface ScheduledEmail {
  scheduleId: string;
  to: string[];
  subject: string;
  /** Holds `REPORT_FILE_URL` wherever the Excel file's address goes, when there is a `file`. */
  html: string;
  /** The whole report as .xlsx, for the function to store and link; null when it has no rows. */
  file: { name: string; base64: string } | null;
}

/** The published portal's origin, which every link in the email points at. */
const portalOrigin = z
  .string()
  .url()
  .refine((u) => u.startsWith("https://"), "The portal URL must be https.")
  .transform((u) => u.replace(/\/+$/, ""));

export const claimInput = z.object({ portalUrl: portalOrigin });

export const sendNowInput = z.object({
  portalUrl: portalOrigin,
  scheduleId: z.string().min(1).max(200),
  /** The signed-in address asking, as Base44 asserts it: only the schedule's owner may send it. */
  email: z.string().trim().toLowerCase().email(),
});

export const settleInput = z.object({
  results: z
    .array(
      z.object({
        scheduleId: z.string().min(1),
        sent: z.array(z.string()).max(100),
        failed: z.array(z.object({ email: z.string(), error: z.string().max(500) })).max(100),
      }),
    )
    .max(500),
});

type ScheduleRow = typeof schema.portalReportSchedules.$inferSelect;
type Outcome = "sending" | "sent" | "partial" | "failed" | "skipped";

async function record(id: string, status: Outcome, note: string | null): Promise<void> {
  await db
    .update(schema.portalReportSchedules)
    .set({ lastStatus: status, lastNote: note })
    .where(eq(schema.portalReportSchedules.id, id));
}

const timingOf = (row: ScheduleRow): ScheduleTiming => ({
  cadence: row.cadence as ScheduleTiming["cadence"],
  weekday: row.weekday,
  monthDay: row.monthDay,
  hour: row.hour,
});

/** "Weekly report" → "weekly-report", for the Excel file's name. */
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "report";

/** The email for one schedule's send on `today` (its own zone's date), or why it cannot be sent. */
async function compose(
  row: ScheduleRow,
  timing: ScheduleTiming,
  today: string,
  portalUrl: string,
  scopes: Map<string, Promise<PortalScope>>,
): Promise<string | ScheduledEmail> {
  const [owner] = await db
    .select({
      id: schema.portalUsers.id,
      email: schema.portalUsers.email,
      name: schema.portalUsers.name,
      status: schema.portalUsers.status,
    })
    .from(schema.portalUsers)
    .where(eq(schema.portalUsers.id, row.portalUserId));
  if (!owner || owner.status !== "approved") {
    return "The person who set this up no longer has portal access.";
  }
  const config = reportConfig.safeParse(row.config);
  if (!config.success)
    return "This schedule's settings are no longer valid. Edit and save it again.";

  let ownerScope = scopes.get(owner.id);
  if (!ownerScope) {
    ownerScope = portalScope(owner);
    scopes.set(owner.id, ownerScope);
  }
  const coverage = reportCoverage(await ownerScope, config.data);
  if (!coverage) return "None of this report's brands or campaigns are available any more.";

  const to = [...new Set(row.recipientEmails.map((e) => e.trim().toLowerCase()))].filter(Boolean);
  if (to.length === 0) return "There is nobody to send it to. Edit the schedule to add an address.";

  const period = PERIOD_FOR_CADENCE[timing.cadence];
  const window = periodWindow(period, today);
  const { columns, breakdown, granularity, campaignIds, layout } = config.data;
  const report = await buildRows(coverage.scope, window, {
    campaignIds,
    breakdown,
    granularity,
    columns,
    sections: layout === "sections",
  });

  const { subject, html } = renderReportEmail({
    name: row.name,
    ownerName: owner.name?.trim() || owner.email,
    brandLabel: brandLabel(coverage),
    periodLabel: PERIOD_LABELS[period],
    cadence: cadenceLabel(timing, row.timezone),
    config: config.data,
    report,
    manageLink: `${portalUrl}/reports`,
  });

  // The brands in the report's own order, as the Reports page's Excel title names them.
  const nameOf = new Map(portalBrands(coverage.scope).map((b) => [b.id, b.name]));
  const brandNames = coverage.brandIds.flatMap((id) => nameOf.get(id) ?? []);
  const file =
    report.rows.length === 0
      ? null
      : {
          name: `${slug(row.name)}-${window.since}-to-${window.until}.xlsx`,
          base64: Buffer.from(reportXlsx({ report, config: config.data, brandNames })).toString(
            "base64",
          ),
        };
  return { scheduleId: row.id, to, subject, html, file };
}

/**
 * Claim every schedule due now and return its email, ready to send. Called by the Base44
 * `report-schedules` function each hour; a schedule is due at or after its hour, once per day of
 * its cadence, on its own time zone's clock (`isDue`).
 */
export async function claimDueReports(
  portalUrl: string,
  now = new Date(),
): Promise<ScheduledEmail[]> {
  const S = schema.portalReportSchedules;
  const rows = await db.select().from(S).where(eq(S.active, true));
  const scopes = new Map<string, Promise<PortalScope>>();
  const emails: ScheduledEmail[] = [];

  for (const row of rows) {
    const timing = timingOf(row);
    let today: string;
    try {
      const local = wallClock(now, row.timezone);
      if (!isDue({ ...timing, active: row.active, lastRunDate: row.lastRunDate }, local)) continue;
      today = local.date;
    } catch {
      await record(
        row.id,
        "failed",
        `Unknown time zone "${row.timezone}". Edit and save the schedule.`,
      );
      continue;
    }

    const claimed = await db
      .update(S)
      .set({ lastRunDate: today })
      .where(and(eq(S.id, row.id), or(isNull(S.lastRunDate), ne(S.lastRunDate, today))))
      .returning({ id: S.id });
    if (claimed.length === 0) continue; // another sweep took it

    try {
      const out = await compose(row, timing, today, portalUrl, scopes);
      if (typeof out === "string") {
        await record(row.id, "skipped", out);
        continue;
      }
      emails.push(out);
      await record(row.id, "sending", null);
    } catch (e) {
      console.error(`[report-schedules] building ${row.id} failed`, e);
      await record(
        row.id,
        "failed",
        "The report could not be built. It will be tried again next time.",
      );
    }
  }
  return emails;
}

/**
 * One schedule's email, now — its owner's "Send now". Outside the day's claim: `last_run_date` is
 * left alone, so the regular send still goes when it is due, paused or not. What `SendEmail` then
 * does is settled like any run and shows as the schedule's last one. A refusal is returned for the
 * page to show, and leaves the schedule's last run as it was.
 */
export async function sendScheduleNow(
  input: z.infer<typeof sendNowInput>,
  now = new Date(),
): Promise<ScheduledEmail | { error: string }> {
  const S = schema.portalReportSchedules;
  const [row] = await db.select().from(S).where(eq(S.id, input.scheduleId));
  const [owner] = row
    ? await db
        .select({ email: schema.portalUsers.email })
        .from(schema.portalUsers)
        .where(eq(schema.portalUsers.id, row.portalUserId))
    : [];
  if (!row || !owner) return { error: "That schedule no longer exists." };
  if (owner.email.trim().toLowerCase() !== input.email) {
    return { error: "Only the person who set up this schedule can send it." };
  }

  let today: string;
  try {
    today = wallClock(now, row.timezone).date;
  } catch {
    return { error: `Unknown time zone "${row.timezone}". Edit and save the schedule.` };
  }
  try {
    const out = await compose(row, timingOf(row), today, input.portalUrl, new Map());
    if (typeof out === "string") return { error: out };
    await record(row.id, "sending", null);
    return out;
  } catch (e) {
    console.error(`[report-schedules] building ${row.id} to send now failed`, e);
    return { error: "The report could not be built. Try again in a moment." };
  }
}

/**
 * Record what `SendEmail` did with each claimed schedule's email, and report each outcome to the
 * product analytics (`report_email`), which is how the admin console counts scheduled sends.
 */
export async function settleReports(
  results: z.infer<typeof settleInput>["results"],
  now = new Date(),
): Promise<{ settled: number }> {
  const S = schema.portalReportSchedules;
  let settled = 0;
  for (const r of results) {
    const [row] = await db.select({ id: S.id }).from(S).where(eq(S.id, r.scheduleId));
    if (!row) continue;
    const status: Outcome =
      r.failed.length === 0 ? "sent" : r.sent.length > 0 ? "partial" : "failed";
    await db
      .update(S)
      .set({
        lastStatus: status,
        lastNote: r.failed.length
          ? `Couldn't deliver to ${r.failed.map((f) => f.email).join(", ")}.`
          : null,
        ...(r.sent.length > 0 ? { lastSentAt: now } : {}),
      })
      .where(eq(S.id, r.scheduleId));
    recordAppEvents([
      {
        occurredAt: now,
        surface: "server",
        source: "server",
        name: "report_email",
        actorKind: "system",
        props: {
          scheduleId: r.scheduleId,
          status,
          recipients: r.sent.length + r.failed.length,
        },
      },
    ]);
    settled++;
  }
  return { settled };
}
