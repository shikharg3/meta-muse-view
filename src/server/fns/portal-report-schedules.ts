import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db/client";
import { wallClock } from "@/lib/berlin-time";
import {
  cadenceLabel,
  isDue,
  PERIOD_LABELS,
  periodWindow,
  reportConfig,
  type ScheduleTiming,
  type SchedulePeriod,
} from "@/portal/report-schedule";
import { portalScope, type PortalActor, type PortalScope } from "@/portal/scope";
import { recordAppEvents } from "./app-events";
import { buildRows } from "./portal-report";
import { renderReportEmail } from "./portal-report-email";
import { brandLabel, covers, reportCoverage } from "./portal-saved-reports";

/**
 * The scheduled-report sweep, in two halves either side of Base44's `SendEmail`.
 *
 * The VPS cannot send email and Base44 cannot read the figures, so the clock and the mail live in
 * Base44 — an hourly workflow runs the `report-schedules` backend function — and the reports are
 * built here:
 *
 *   workflow ─▶ report-schedules ──staff token──▶ POST /api/v1/report-schedules/claim
 *                 │                                 (claims due schedules, builds each report,
 *                 │                                  returns finished emails)
 *                 ├─ SendEmail, one per recipient
 *                 └──────────────staff token──▶ POST /api/v1/report-schedules/settle
 *                                                   (records what was delivered)
 *
 * At most once, never twice: a schedule's day is claimed (`last_run_date`) BEFORE its report is
 * built, in one conditional UPDATE, so overlapping or repeated sweeps cannot both send it. A send
 * that fails after the claim is reported on the schedule (`last_status` / `last_note`), not
 * retried into a duplicate.
 *
 * Who receives a report is decided again at every send, from scratch: the owner must still be an
 * approved login whose scope holds the report's brands (`reportCoverage`, strict), and each
 * recipient must see every campaign the report can contain through their OWN grants (`covers`).
 * Anyone who has lost access since the schedule was saved is left out, and said so.
 */

export interface ScheduledEmail {
  scheduleId: string;
  to: string[];
  subject: string;
  html: string;
}

export const claimInput = z.object({
  /** The published portal's origin, which every link in the email points at. */
  portalUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith("https://"), "The portal URL must be https.")
    .transform((u) => u.replace(/\/+$/, "")),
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

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The email for one claimed schedule, or why it cannot be sent. */
async function compose(
  row: ScheduleRow,
  timing: ScheduleTiming,
  today: string,
  portalUrl: string,
  scopes: Map<string, Promise<PortalScope>>,
): Promise<string | { email: ScheduledEmail; note: string | null }> {
  const people = await db
    .select({
      id: schema.portalUsers.id,
      email: schema.portalUsers.email,
      name: schema.portalUsers.name,
      status: schema.portalUsers.status,
    })
    .from(schema.portalUsers)
    .where(inArray(schema.portalUsers.id, [...new Set([row.portalUserId, ...row.recipientIds])]));
  const byId = new Map<string, PortalActor>(people.map((p) => [p.id, p]));

  const owner = byId.get(row.portalUserId);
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

  const to: string[] = [];
  let leftOut = 0;
  for (const id of row.recipientIds) {
    const person = byId.get(id);
    if (person && (await covers(person, coverage.campaignIds, scopes))) to.push(person.email);
    else leftOut++;
  }
  if (to.length === 0) return "No recipient can see everything in this report any more.";

  const window = periodWindow(row.period as SchedulePeriod, today);
  const { columns, breakdown, granularity, campaignIds, layout, csvFormat } = config.data;
  const report = await buildRows(coverage.scope, window, {
    campaignIds,
    breakdown,
    granularity,
    columns,
    sections: layout === "sections",
  });

  // The buttons open this exact report — same filters, same dates, same layout — so the page agrees
  // with the email even after the schedule's next run has moved the window on, and the CSV it
  // downloads is the one this email describes. Every id in it is a filter the portal re-applies
  // over whoever opens it, so forwarding the link reveals nothing.
  const linkConfig = {
    brandIds: coverage.brandIds,
    campaignIds,
    columns,
    breakdown,
    granularity,
    layout,
    csvFormat,
    days: "custom",
    customFrom: window.since,
    customTo: window.until,
  };
  const link = `${portalUrl}/reports?r=${Buffer.from(JSON.stringify(linkConfig)).toString("base64url")}`;

  const { subject, html } = renderReportEmail({
    name: row.name,
    ownerName: owner.name?.trim() || owner.email,
    brandLabel: brandLabel(coverage),
    periodLabel: PERIOD_LABELS[row.period as SchedulePeriod] ?? row.period,
    cadence: cadenceLabel(timing, row.timezone),
    config: config.data,
    report,
    link,
    csvLink: `${link}&download=csv`,
    manageLink: `${portalUrl}/reports`,
  });
  return {
    email: { scheduleId: row.id, to, subject, html },
    note: leftOut
      ? `${leftOut} ${plural(leftOut, "recipient", "recipients")} no longer ${plural(leftOut, "has", "have")} access to everything in this report and ${plural(leftOut, "was", "were")} left out.`
      : null,
  };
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
    const timing: ScheduleTiming = {
      cadence: row.cadence as ScheduleTiming["cadence"],
      weekday: row.weekday,
      monthDay: row.monthDay,
      hour: row.hour,
    };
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
      emails.push(out.email);
      await record(row.id, "sending", out.note);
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
    const [row] = await db
      .select({ lastStatus: S.lastStatus, lastNote: S.lastNote })
      .from(S)
      .where(eq(S.id, r.scheduleId));
    if (!row) continue;
    const status: Outcome =
      r.failed.length === 0 ? "sent" : r.sent.length > 0 ? "partial" : "failed";
    const failures = r.failed.length
      ? `Couldn't deliver to ${r.failed.map((f) => f.email).join(", ")}.`
      : null;
    // The claim's own note (recipients left out) belongs to this run; anything older does not.
    const carried = row.lastStatus === "sending" ? row.lastNote : null;
    await db
      .update(S)
      .set({
        lastStatus: status,
        lastNote: [carried, failures].filter(Boolean).join(" ") || null,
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
