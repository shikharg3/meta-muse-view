import { and, asc, eq, ne, sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { wallClock } from "@/lib/berlin-time";
import { currentPortalActor } from "@/portal/context";
import {
  isDue,
  nextSendDate,
  PERIOD_FOR_CADENCE,
  reportConfig,
  templateConfig,
  type ReportConfig,
  type ScheduleInput,
  type ScheduleTiming,
  type SchedulePeriod,
  type TemplateConfig,
  type TemplateInput,
} from "@/portal/report-schedule";
import {
  canSeeCampaign,
  narrowToPortalBrands,
  portalBrands,
  portalScope,
  type PortalScope,
} from "@/portal/scope";

/**
 * A portal user's saved report templates and report schedules.
 *
 * Every function here acts for `currentPortalActor()` — the signed-in client, or the client an
 * agency admin is previewing — and touches only that login's own rows: each read and write is
 * keyed on the actor's id, never on an id from the request alone.
 *
 * Domain refusals are RETURNED as `{ error }`, not thrown: the portal transport turns an unknown
 * throw into a bare 500, and "you already have a template called that" is an answer the page
 * shows, not a fault.
 */

const TEMPLATE_LIMIT = 50;
const SCHEDULE_LIMIT = 20;

export type Refusal = { error: string };

// ── Coverage: what a report reaches ──────────────────────────────────────────────────────────────

export interface Coverage {
  /** The scope narrowed to the report's brands. */
  scope: PortalScope;
  /** The report's brands that are still in scope. */
  brandIds: string[];
  /** Every campaign the report can include. */
  campaignIds: string[];
}

/**
 * The part of `scope` a report configuration reaches, or null when it reaches nothing.
 *
 * Unlike `narrowToPortalBrands` on its own, which reads "none of these brands" as "all of them",
 * this is strict: a report about brands its owner has since lost reaches NOTHING. A scheduled send
 * must never quietly widen into the owner's other brands and mail them to people checked only
 * against the brands the schedule names.
 */
export function reportCoverage(
  scope: PortalScope,
  config: Pick<ReportConfig, "brandIds" | "campaignIds">,
): Coverage | null {
  const known = new Set(portalBrands(scope).map((b) => b.id));
  const brandIds = config.brandIds.filter((id) => known.has(id));
  if (brandIds.length === 0) return null;
  const narrowed = narrowToPortalBrands(scope, brandIds);
  const wanted = new Set(config.campaignIds);
  const campaignIds =
    wanted.size === 0 ? narrowed.campaignIds : narrowed.campaignIds.filter((id) => wanted.has(id));
  if (campaignIds.length === 0) return null;
  return { scope: narrowed, brandIds, campaignIds };
}

/** Brand names for a coverage, in words: "Acme, Beta +2 more". */
export function brandLabel(coverage: Coverage): string {
  const names = portalBrands(coverage.scope)
    .filter((b) => coverage.brandIds.includes(b.id))
    .map((b) => b.name);
  if (names.length <= 3) return names.join(", ");
  return `${names.slice(0, 2).join(", ")} +${names.length - 2} more`;
}

/** A configuration's ids kept to what the caller can see, or a refusal when no brand remains. */
function inScope<C extends ReportConfig>(scope: PortalScope, config: C): C | Refusal {
  const known = new Set(portalBrands(scope).map((b) => b.id));
  const brandIds = config.brandIds.filter((id) => known.has(id));
  if (brandIds.length === 0) return { error: "Pick at least one of your brands." };
  const campaignIds = config.campaignIds.filter((id) => canSeeCampaign(scope, id));
  return { ...config, brandIds, campaignIds };
}

const isRefusal = (v: unknown): v is Refusal =>
  typeof v === "object" && v !== null && "error" in v && typeof v.error === "string";

/** One login's saves are serialised, so the name and limit checks cannot race a second tab. */
const lockFor = (table: string, portalUserId: string) =>
  sql`select pg_advisory_xact_lock(hashtext(${table}), hashtext(${portalUserId}))`;

// ── Templates ─────────────────────────────────────────────────────────────────────────────────────

export interface SavedTemplate {
  id: string;
  name: string;
  config: TemplateConfig;
  isDefault: boolean;
  updatedAt: string;
}

/** The caller's templates, by name. One that no longer parses is left out rather than failing all. */
export async function fetchReportTemplates(): Promise<SavedTemplate[]> {
  const actor = currentPortalActor();
  const rows = await db
    .select()
    .from(schema.portalReportTemplates)
    .where(eq(schema.portalReportTemplates.portalUserId, actor.id))
    .orderBy(asc(sql`lower(${schema.portalReportTemplates.name})`));
  const out: SavedTemplate[] = [];
  for (const r of rows) {
    const config = templateConfig.safeParse(r.config);
    if (!config.success) continue;
    out.push({
      id: r.id,
      name: r.name,
      config: config.data,
      isDefault: r.isDefault,
      updatedAt: r.updatedAt.toISOString(),
    });
  }
  return out;
}

export async function saveReportTemplate(input: TemplateInput): Promise<SavedTemplate | Refusal> {
  const actor = currentPortalActor();
  const config = inScope(await portalScope(actor), input.config);
  if (isRefusal(config)) return config;

  const T = schema.portalReportTemplates;
  return db.transaction(async (tx) => {
    await tx.execute(lockFor("portal_report_templates", actor.id));

    const clash = await tx
      .select({ id: T.id })
      .from(T)
      .where(
        and(
          eq(T.portalUserId, actor.id),
          sql`lower(${T.name}) = lower(${input.name})`,
          input.id ? ne(T.id, input.id) : undefined,
        ),
      );
    if (clash.length > 0) return { error: `You already have a template called "${input.name}".` };

    const now = new Date();
    let id = input.id;
    if (id) {
      const updated = await tx
        .update(T)
        .set({ name: input.name, config, isDefault: input.isDefault, updatedAt: now })
        .where(and(eq(T.id, id), eq(T.portalUserId, actor.id)))
        .returning({ id: T.id });
      if (updated.length === 0) return { error: "That template no longer exists." };
    } else {
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(T)
        .where(eq(T.portalUserId, actor.id));
      if (n >= TEMPLATE_LIMIT) {
        return { error: `You can keep up to ${TEMPLATE_LIMIT} templates. Delete one first.` };
      }
      id = crypto.randomUUID();
      await tx.insert(T).values({
        id,
        portalUserId: actor.id,
        name: input.name,
        config,
        isDefault: input.isDefault,
      });
    }
    // At most one default per login: choosing this one clears the others.
    if (input.isDefault) {
      await tx
        .update(T)
        .set({ isDefault: false })
        .where(and(eq(T.portalUserId, actor.id), ne(T.id, id), eq(T.isDefault, true)));
    }
    return {
      id,
      name: input.name,
      config,
      isDefault: input.isDefault,
      updatedAt: now.toISOString(),
    };
  });
}

export async function deleteReportTemplate(input: { id: string }): Promise<{ ok: true }> {
  const actor = currentPortalActor();
  await db
    .delete(schema.portalReportTemplates)
    .where(
      and(
        eq(schema.portalReportTemplates.id, input.id),
        eq(schema.portalReportTemplates.portalUserId, actor.id),
      ),
    );
  return { ok: true };
}

// ── Schedules ─────────────────────────────────────────────────────────────────────────────────────

export interface ScheduleView extends ScheduleTiming {
  id: string;
  name: string;
  config: ReportConfig;
  /** The window each email covers — always the cadence's (`PERIOD_FOR_CADENCE`). */
  period: SchedulePeriod;
  timezone: string;
  /** The addresses it goes to, as the owner typed them. */
  recipients: string[];
  active: boolean;
  /** The next send, on the schedule's own clock; null while paused. */
  nextSend: { date: string; hour: number } | null;
  lastSentAt: string | null;
  lastStatus: string | null;
  lastNote: string | null;
}

type ScheduleRow = typeof schema.portalReportSchedules.$inferSelect;

function viewOf(row: ScheduleRow, now: Date): ScheduleView | null {
  const config = reportConfig.safeParse(row.config);
  if (!config.success) return null;
  const timing: ScheduleTiming = {
    cadence: row.cadence as ScheduleTiming["cadence"],
    weekday: row.weekday,
    monthDay: row.monthDay,
    hour: row.hour,
  };
  return {
    ...timing,
    id: row.id,
    name: row.name,
    config: config.data,
    period: PERIOD_FOR_CADENCE[timing.cadence],
    timezone: row.timezone,
    recipients: row.recipientEmails,
    active: row.active,
    nextSend: row.active
      ? {
          date: nextSendDate(
            { ...timing, lastRunDate: row.lastRunDate },
            wallClock(now, row.timezone),
          ),
          hour: row.hour,
        }
      : null,
    lastSentAt: row.lastSentAt?.toISOString() ?? null,
    lastStatus: row.lastStatus,
    lastNote: row.lastNote,
  };
}

export async function fetchReportSchedules(now = new Date()): Promise<ScheduleView[]> {
  const actor = currentPortalActor();
  const rows = await db
    .select()
    .from(schema.portalReportSchedules)
    .where(eq(schema.portalReportSchedules.portalUserId, actor.id))
    .orderBy(asc(sql`lower(${schema.portalReportSchedules.name})`));
  return rows.flatMap((r) => {
    const v = viewOf(r, now);
    return v ? [v] : [];
  });
}

export async function saveReportSchedule(
  input: ScheduleInput,
  now = new Date(),
): Promise<ScheduleView | Refusal> {
  const actor = currentPortalActor();
  const scope = await portalScope(actor);
  const config = inScope(scope, input.config);
  if (isRefusal(config)) return config;
  const coverage = reportCoverage(scope, config);
  if (!coverage) return { error: "None of the selected campaigns are available to you." };

  const timing: ScheduleTiming = {
    cadence: input.cadence,
    weekday: input.weekday,
    monthDay: input.monthDay,
    hour: input.hour,
  };
  const local = wallClock(now, input.timezone);

  const S = schema.portalReportSchedules;
  const saved = await db.transaction(async (tx): Promise<ScheduleRow | Refusal> => {
    await tx.execute(lockFor("portal_report_schedules", actor.id));

    const [existing] = input.id
      ? await tx
          .select()
          .from(S)
          .where(and(eq(S.id, input.id), eq(S.portalUserId, actor.id)))
      : [];
    if (input.id && !existing) return { error: "That schedule no longer exists." };

    // A schedule whose time today has already passed starts tomorrow (or on its next day), not the
    // moment the next sweep sees it: saving at 10:30 a report set for 09:00 must not send at 11:00.
    const lastRunDate = isDue({ ...timing, active: true, lastRunDate: null }, local)
      ? local.date
      : (existing?.lastRunDate ?? null);

    const values = {
      name: input.name,
      config,
      period: PERIOD_FOR_CADENCE[input.cadence],
      ...timing,
      timezone: input.timezone,
      recipientEmails: input.recipients,
      active: input.active,
      lastRunDate,
      updatedAt: now,
    };
    if (existing) {
      const [row] = await tx.update(S).set(values).where(eq(S.id, existing.id)).returning();
      return row;
    }
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(S)
      .where(eq(S.portalUserId, actor.id));
    if (n >= SCHEDULE_LIMIT) {
      return { error: `You can have up to ${SCHEDULE_LIMIT} scheduled reports. Delete one first.` };
    }
    const [row] = await tx
      .insert(S)
      .values({ id: crypto.randomUUID(), portalUserId: actor.id, ...values })
      .returning();
    return row;
  });
  if (isRefusal(saved)) return saved;

  const view = viewOf(saved, now);
  return view ?? { error: "The schedule was saved but could not be read back." };
}

export async function deleteReportSchedule(input: { id: string }): Promise<{ ok: true }> {
  const actor = currentPortalActor();
  await db
    .delete(schema.portalReportSchedules)
    .where(
      and(
        eq(schema.portalReportSchedules.id, input.id),
        eq(schema.portalReportSchedules.portalUserId, actor.id),
      ),
    );
  return { ok: true };
}
