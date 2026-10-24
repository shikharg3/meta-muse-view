import { z } from "zod";
import { addDays, isYmd, windowFromDates, type DateWindow } from "@/lib/range";
import { isTimeZone, type LocalNow } from "@/lib/berlin-time";
import {
  knownColumnKeys,
  MAX_REPORT_COLUMNS,
  PORTAL_REPORT_BREAKDOWN_KEYS,
} from "@/portal/report-columns";

/**
 * Saved and scheduled portal reports: what a configuration may hold, and when a schedule runs.
 *
 * Pure on purpose — no database, no clock of its own. The portal ops (`portal-saved-reports.ts`)
 * validate with these schemas and the sweep (`portal-report-schedules.ts`) decides with these
 * functions, each handing in the wall clock it read.
 */

const ids = (max: number) => z.array(z.string().min(1).max(200)).max(max);

/**
 * What a report shows, without when: shared by templates and schedules.
 *
 * Brand and campaign ids are FILTERS over the caller's scope, exactly as `portalReport` reads
 * them — never a lookup — so a stored id the owner has since lost simply contributes nothing.
 * Columns are catalog keys (`@/portal/report-columns`): an unknown one is dropped rather than
 * failing the whole configuration, so a template saved before a column was retired still loads.
 */
export const reportConfig = z.object({
  brandIds: ids(100).min(1, "Pick at least one brand."),
  campaignIds: ids(500).default([]),
  columns: z
    .array(z.string().max(100))
    .max(MAX_REPORT_COLUMNS)
    .transform(knownColumnKeys)
    .refine((keys) => keys.length > 0, "Pick at least one column."),
  breakdown: z.enum(PORTAL_REPORT_BREAKDOWN_KEYS),
  granularity: z.enum(["range", "day", "week"]),
  /**
   * How a daily or weekly report is laid out: one table, or a section per row label with its own
   * Total (`PortalReport.sections`). Defaulted, so configurations saved before it still parse.
   */
  layout: z.enum(["table", "sections"]).default("table"),
});
export type ReportConfig = z.infer<typeof reportConfig>;

/** A template: the builder's whole configuration, its date range included. */
export const templateConfig = reportConfig
  .extend({
    days: z.enum(["7", "14", "30", "90", "custom"]),
    customFrom: z.string().max(10).optional(),
    customTo: z.string().max(10).optional(),
  })
  .superRefine((c, ctx) => {
    if (c.days === "custom" && !(isYmd(c.customFrom) && isYmd(c.customTo))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A custom range needs both dates.",
        path: ["customFrom"],
      });
    }
  })
  .transform((c) =>
    c.days === "custom" ? c : { ...c, customFrom: undefined, customTo: undefined },
  );
export type TemplateConfig = z.infer<typeof templateConfig>;

export const templateInput = z.object({
  /** Present = update that template; absent = create. */
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1, "Name the template.").max(80),
  config: templateConfig,
  isDefault: z.boolean().default(false),
});
export type TemplateInput = z.infer<typeof templateInput>;

/**
 * The window each scheduled send covers, resolved on the day it runs. Always complete days. Not
 * chosen: a schedule's cadence decides it (`PERIOD_FOR_CADENCE`), so a weekly email always covers
 * last week and no two sends overlap or leave a gap.
 */
export const SCHEDULE_PERIODS = ["yesterday", "last_week", "last_month"] as const;
export type SchedulePeriod = (typeof SCHEDULE_PERIODS)[number];

export const PERIOD_LABELS: Record<SchedulePeriod, string> = {
  yesterday: "Yesterday",
  last_week: "Last week (Mon–Sun)",
  last_month: "Last month",
};

export const CADENCES = ["daily", "weekly", "monthly"] as const;
export type Cadence = (typeof CADENCES)[number];

/** The period each cadence's email covers. */
export const PERIOD_FOR_CADENCE: Record<Cadence, SchedulePeriod> = {
  daily: "yesterday",
  weekly: "last_week",
  monthly: "last_month",
};

/** At most this many addresses per schedule. */
export const MAX_RECIPIENTS = 25;

/** When a schedule runs. `weekday` is 1=Mon … 7=Sun; `monthDay` 1-28 (every month has one). */
export interface ScheduleTiming {
  cadence: Cadence;
  weekday: number | null;
  monthDay: number | null;
  hour: number;
}

export const scheduleInput = z
  .object({
    /** Present = update that schedule; absent = create. */
    id: z.string().min(1).optional(),
    name: z.string().trim().min(1, "Name the schedule.").max(80),
    config: reportConfig,
    cadence: z.enum(CADENCES),
    weekday: z.number().int().min(1).max(7).nullable().optional(),
    monthDay: z.number().int().min(1).max(28).nullable().optional(),
    hour: z.number().int().min(0).max(23),
    timezone: z.string().min(1).max(64).refine(isTimeZone, "Unknown time zone."),
    /**
     * Any address, typed by the owner — not only portal logins: the email carries the totals and
     * a link to the Excel file, and needs no sign-in to read.
     */
    recipients: z
      .array(z.string().trim().toLowerCase().email("That isn't an email address.").max(254))
      .min(1, "Add at least one recipient.")
      .max(MAX_RECIPIENTS, `A schedule can go to at most ${MAX_RECIPIENTS} addresses.`),
    active: z.boolean(),
  })
  .superRefine((s, ctx) => {
    if (s.cadence === "weekly" && !s.weekday) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Pick a weekday.", path: ["weekday"] });
    }
    if (s.cadence === "monthly" && !s.monthDay) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Pick a day.", path: ["monthDay"] });
    }
  })
  .transform((s) => ({
    ...s,
    // Only the field the cadence reads is kept, so a schedule switched from weekly to daily does
    // not carry a stale weekday that a later reader could mistake for meaningful.
    weekday: s.cadence === "weekly" ? (s.weekday ?? null) : null,
    monthDay: s.cadence === "monthly" ? (s.monthDay ?? null) : null,
    recipients: [...new Set(s.recipients)],
  }));
export type ScheduleInput = z.infer<typeof scheduleInput>;

/** Monday = 1 … Sunday = 7, matching the `weekday` column. */
export function isoWeekday(ymd: string): number {
  const day = new Date(`${ymd}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return day === 0 ? 7 : day;
}

/** Whether a schedule sends on the calendar date `ymd` (its own zone's date). */
export function runsOn(t: ScheduleTiming, ymd: string): boolean {
  if (t.cadence === "weekly") return isoWeekday(ymd) === t.weekday;
  if (t.cadence === "monthly") return Number(ymd.slice(8, 10)) === t.monthDay;
  return true;
}

/**
 * Whether a schedule should send now, given the wall clock in ITS zone.
 *
 * "At or after the hour, not yet today" rather than "in the hour": the sweep runs hourly, and a
 * sweep that is late or skipped must still deliver the day's report rather than drop it.
 */
export function isDue(
  s: ScheduleTiming & { active: boolean; lastRunDate: string | null },
  local: LocalNow,
): boolean {
  return s.active && s.lastRunDate !== local.date && local.hour >= s.hour && runsOn(s, local.date);
}

/**
 * The date of the next send, in the schedule's zone: today when today's has not gone yet, else the
 * next date the cadence lands on. Weekly and monthly schedules always land within 31 days.
 */
export function nextSendDate(
  s: ScheduleTiming & { lastRunDate: string | null },
  local: LocalNow,
): string {
  if (runsOn(s, local.date) && s.lastRunDate !== local.date) return local.date;
  for (let i = 1; i <= 31; i++) {
    const d = addDays(local.date, i);
    if (runsOn(s, d)) return d;
  }
  return addDays(local.date, 1);
}

/**
 * The complete days a send on `today` covers. Every period ends yesterday at the latest: a report
 * emailed in the morning about a day that has barely started would read as a collapse.
 */
export function periodWindow(period: SchedulePeriod, today: string): DateWindow {
  const yesterday = addDays(today, -1);
  switch (period) {
    case "yesterday":
      return windowFromDates(yesterday, yesterday);
    case "last_week": {
      const monday = addDays(today, -(isoWeekday(today) - 1));
      return windowFromDates(addDays(monday, -7), addDays(monday, -1));
    }
    case "last_month": {
      const lastOfPrevious = addDays(`${today.slice(0, 8)}01`, -1);
      return windowFromDates(`${lastOfPrevious.slice(0, 8)}01`, lastOfPrevious);
    }
  }
}

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const hh = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

const ordinal = (n: number): string => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
};

/** "every Monday at 09:00 (Europe/Berlin)" — how often, in words, for the email's footer. */
export function cadenceLabel(t: ScheduleTiming, timezone: string): string {
  const at = `at ${hh(t.hour)} (${timezone})`;
  if (t.cadence === "weekly") return `every ${WEEKDAYS[(t.weekday ?? 1) - 1]} ${at}`;
  if (t.cadence === "monthly") return `on the ${ordinal(t.monthDay ?? 1)} of every month ${at}`;
  return `every day ${at}`;
}
