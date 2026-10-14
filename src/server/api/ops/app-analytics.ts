import { z } from "zod";
import { requireSuperadmin } from "@/server/fns/auth";
import {
  MAX_DAYS,
  TIMELINE_MAX_LIMIT,
  fetchAnalyticsAdminActivity,
  fetchAnalyticsHealth,
  fetchAnalyticsLive,
  fetchAnalyticsOverview,
  fetchAnalyticsPeople,
  fetchAnalyticsUsage,
  fetchAnalyticsUserTimeline,
} from "@/server/fns/app-analytics-queries";
import { defineOp, staffName } from "../registry";
import { ymd } from "../schemas";

/**
 * Super-admin product analytics: the reads behind the DOT Analytics console's `/admin/analytics`
 * (`src/server/fns/app-analytics-queries.ts`).
 *
 * Every handler opens with `requireSuperadmin()`: the answers name every client login, what it did
 * and what its questions to the assistant were, which no other admin may read. The query functions
 * themselves are unguarded, so the check lives here, at the only door. For the same reason none of
 * these is in `ANALYTICS_CONSOLE_OPS` (`http.ts`): an admin limited to that console is refused
 * before the guard is reached, and super admins are not limited by it.
 */

/** The dashboard's common filter. Nulls are accepted for "not set" so a cleared picker can be sent as is. */
const analyticsFilter = z.object({
  days: z.number().int().min(1).max(MAX_DAYS).optional(),
  since: ymd.nullish(),
  until: ymd.nullish(),
  includeInternal: z.boolean().optional(),
  clientId: z.string().min(1).max(64).nullish(),
});

export const analyticsOverview = defineOp({
  name: staffName("analyticsOverview"),
  mode: "read",
  input: analyticsFilter,
  handler: async (input) => {
    await requireSuperadmin();
    return fetchAnalyticsOverview(input);
  },
});

export const analyticsPeople = defineOp({
  name: staffName("analyticsPeople"),
  mode: "read",
  input: analyticsFilter.extend({ kind: z.enum(["client", "staff", "all"]).optional() }),
  handler: async (input) => {
    await requireSuperadmin();
    return fetchAnalyticsPeople(input);
  },
});

export const analyticsUserTimeline = defineOp({
  name: staffName("analyticsUserTimeline"),
  mode: "read",
  input: z.object({
    email: z.string().email(),
    days: z.number().int().min(1).max(MAX_DAYS).optional(),
    limit: z.number().int().min(1).max(TIMELINE_MAX_LIMIT).optional(),
  }),
  handler: async (input) => {
    await requireSuperadmin();
    return fetchAnalyticsUserTimeline(input);
  },
});

export const analyticsUsage = defineOp({
  name: staffName("analyticsUsage"),
  mode: "read",
  input: analyticsFilter,
  handler: async (input) => {
    await requireSuperadmin();
    return fetchAnalyticsUsage(input);
  },
});

export const analyticsHealth = defineOp({
  name: staffName("analyticsHealth"),
  mode: "read",
  input: analyticsFilter,
  handler: async (input) => {
    await requireSuperadmin();
    return fetchAnalyticsHealth(input);
  },
});

/** No filter: who is on right now, everyone included. */
export const analyticsLive = defineOp({
  name: staffName("analyticsLive"),
  mode: "read",
  handler: async () => {
    await requireSuperadmin();
    return fetchAnalyticsLive();
  },
});

export const analyticsAdminActivity = defineOp({
  name: staffName("analyticsAdminActivity"),
  mode: "read",
  input: analyticsFilter,
  handler: async (input) => {
    await requireSuperadmin();
    return fetchAnalyticsAdminActivity(input);
  },
});
