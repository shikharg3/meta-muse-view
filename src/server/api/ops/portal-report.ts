import { z } from "zod";
import { resolveWindow } from "@/lib/range";
import { reportConfig, scheduleInput, templateInput } from "@/portal/report-schedule";
import { fetchPortalReport } from "@/server/fns/portal-report";
import {
  deleteReportSchedule,
  deleteReportTemplate,
  fetchReportRecipients,
  fetchReportSchedules,
  fetchReportTemplates,
  saveReportSchedule,
  saveReportTemplate,
} from "@/server/fns/portal-saved-reports";
import { defineOp } from "../registry";
import { idOnly, rangeSpec } from "../schemas";

/**
 * The client's report builder.
 *
 * `portalReport` is reachable with the CLIENT token (`src/server/api/http.ts` routes that token to
 * any op named `portal*` and nothing else), so its schema has NO markup input. Not "ignored if
 * sent" — absent, so there is no field a client could set, and none to read the agency's margin
 * back out of. `brandIds` and `campaignIds` are filters over the caller's resolved scope;
 * `breakdown` is the row axis and `granularity` the time axis, exactly as the builder reads them.
 */
export const portalReport = defineOp({
  name: "portalReport",
  mode: "read",
  input: rangeSpec.extend({
    brandIds: z.array(z.string()).optional(),
    campaignIds: z.array(z.string()).optional(),
    breakdown: z.enum(["total", "campaign"]),
    granularity: z.enum(["range", "day", "week"]),
  }),
  handler: (input) => fetchPortalReport(resolveWindow(input), input),
});

/**
 * Saved templates and email schedules (`src/server/fns/portal-saved-reports.ts`).
 *
 * Each acts on the CALLER's own rows only — the actor comes from the transport, never from the
 * input — and none carries a figure: a template or schedule is a configuration, and the report it
 * describes is built by the same `buildRows` as `portalReport`, at the same per-day commission.
 */
export const portalReportTemplates = defineOp({
  name: "portalReportTemplates",
  mode: "read",
  handler: () => fetchReportTemplates(),
});

export const portalSaveReportTemplate = defineOp({
  name: "portalSaveReportTemplate",
  mode: "write",
  input: templateInput,
  handler: (input) => saveReportTemplate(input),
});

export const portalDeleteReportTemplate = defineOp({
  name: "portalDeleteReportTemplate",
  mode: "write",
  input: idOnly,
  handler: (input) => deleteReportTemplate(input),
});

export const portalReportSchedules = defineOp({
  name: "portalReportSchedules",
  mode: "read",
  handler: () => fetchReportSchedules(),
});

export const portalSaveReportSchedule = defineOp({
  name: "portalSaveReportSchedule",
  mode: "write",
  input: scheduleInput,
  handler: (input) => saveReportSchedule(input),
});

export const portalDeleteReportSchedule = defineOp({
  name: "portalDeleteReportSchedule",
  mode: "write",
  input: idOnly,
  handler: (input) => deleteReportSchedule(input),
});

/**
 * Who a report on this selection may be emailed to: approved portal logins whose own grants show
 * every campaign in it, the caller first. Names and addresses only.
 */
export const portalReportRecipients = defineOp({
  name: "portalReportRecipients",
  mode: "read",
  input: reportConfig.pick({ brandIds: true, campaignIds: true }),
  handler: (input) => fetchReportRecipients(input),
});
