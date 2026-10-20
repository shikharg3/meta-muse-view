import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { addDays } from "@/lib/range";

/**
 * Product analytics for DOT Analytics — the reads behind the super-admin `/admin/analytics` page.
 *
 * Unguarded, like `fetchFinance`: the gate is `requireSuperadmin()` in every handler of
 * `src/server/api/ops/app-analytics.ts`, the only caller. These answers name every client login and
 * what it did, so a new caller must bring that guard with it.
 *
 * Sources: `app_events` (the tracker, the transport's `api_call` timings, `report_email`),
 * `portal_chat_turns` (AI questions), `portal_users` / `portal_grants` / `brands` (who reaches which
 * client), `portal_report_templates` / `portal_report_schedules`, and `audit_log` (admin writes).
 * Every aggregate runs in SQL; TypeScript only shapes rows and fills missing days with zeros.
 *
 * Definitions every read shares:
 * - **Range** — UTC calendar days. `since`/`until` win over `days`; `until` defaults to today; a
 *   reversed pair is swapped; a window longer than `MAX_DAYS` keeps its last `MAX_DAYS` days (older
 *   events are pruned anyway). The previous period is as many days again, immediately before.
 * - **Internal** — an event is internal when its actor is staff (`actor_kind = 'staff'`), it was
 *   recorded during an admin preview (`view_as_email`), or its actor's address is a `users` row or
 *   on the agency's domain. A `report_email` has no actor, so it takes its schedule owner's.
 *   Internal rows are excluded from every client metric unless `includeInternal`; console-admin
 *   figures are made of nothing else and ignore the switch. AI turns are internal when previewed
 *   (`viewed_by`) or asked by an internal login.
 * - **Client filter** (`clientId`, a `brands.id`) — events whose `client_ids` contain it. Two
 *   kinds carry none and borrow a login's reach instead: a `report_email` counts when its schedule
 *   owner can reach the client, a portal `api_call` when its login (the actor, or the previewed
 *   `view_as_email`) can — for every client that login reaches. AI turns count when their brand
 *   resolves to it (see `turnsSql`); per-login figures keep the logins that reach it (see
 *   `LOGIN_CLIENTS`). It applies to every figure, console ones included, so a console event
 *   without client ids drops out under a filter.
 * - **Actor** — `actor_email`, falling back to `actor_id`; active = >= 1 event in the period.
 * - **Portal usage** — active users, sessions, page views and minutes count `surface = 'portal'`
 *   events (an admin preview is portal usage, and internal). Console use is reported as console
 *   admins: distinct staff actors with any event, preview included.
 * - **Session** — a `session_id`, counted on the day of its first event in the queried window;
 *   engaged minutes = its `page_leave` durations. `api_call` rows carry no session.
 * - **Features** — browser events (`source = 'client'`) other than `AUTOMATIC_EVENTS`.
 * - **Scheduled emails** — `report_email` events: sent = status `sent` or `partial` (someone got
 *   it), failed = `failed`; `skipped` is neither.
 */

const DEFAULT_DAYS = 30;
/** The retention horizon: `app_events` rows older than this are deleted daily. */
export const MAX_DAYS = 400;
const INTERNAL_DOMAIN = "@dotaudiences.com";
/** What the tracker and the transport send on their own; any other browser event is a choice. */
const AUTOMATIC_EVENTS = [
  "session_start",
  "page_view",
  "page_leave",
  "page_perf",
  "js_error",
  "client_api_error",
  "hint_open",
  "api_call",
];
/** The name every per-client row falls back to when its id is no longer a `brands` row. */
const UNKNOWN_CLIENT = "Unknown client";
/** Long tails cut from the health and hint tables — the dashboard shows the worst offenders. */
const TABLE_LIMIT = 100;

// ── Filter and range ─────────────────────────────────────────────────────────────────────────────

export interface AnalyticsFilter {
  days?: number;
  since?: string | null;
  until?: string | null;
  includeInternal?: boolean;
  clientId?: string | null;
}

export interface AnalyticsRange {
  since: string;
  until: string;
  days: number;
}

export interface Delta {
  value: number;
  previous: number;
}

export interface Device {
  browser: string;
  os: string;
  deviceType: string;
}

/** A resolved range plus the instants its SQL compares against. */
interface Window {
  range: AnalyticsRange;
  /** `since` 00:00 UTC, inclusive. */
  start: string;
  /** The day after `until`, 00:00 UTC, exclusive. */
  end: string;
  /** Start of the previous period, inclusive; it ends at `start`. */
  prevStart: string;
}

interface Scope {
  includeInternal: boolean;
  clientId: string | null;
}

const midnight = (ymd: string): string => `${ymd}T00:00:00.000Z`;

const spanDays = (since: string, until: string): number =>
  Math.round((Date.parse(midnight(until)) - Date.parse(midnight(since))) / 86_400_000) + 1;

/** Resolve a filter's range — see "Range" above. */
function analyticsWindow(f: AnalyticsFilter): Window {
  let until = f.until ?? new Date().toISOString().slice(0, 10);
  let since = f.since ?? addDays(until, -((f.days ?? DEFAULT_DAYS) - 1));
  if (since > until) [since, until] = [until, since];
  if (spanDays(since, until) > MAX_DAYS) since = addDays(until, -(MAX_DAYS - 1));
  const days = spanDays(since, until);
  return {
    range: { since, until, days },
    start: midnight(since),
    end: midnight(addDays(until, 1)),
    prevStart: midnight(addDays(since, -days)),
  };
}

const scopeOf = (f: AnalyticsFilter): Scope => ({
  includeInternal: f.includeInternal ?? false,
  clientId: f.clientId ?? null,
});

// ── Row shaping ──────────────────────────────────────────────────────────────────────────────────

/** Postgres hands bigint and numeric back as strings; every figure leaves here as a number. */
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const round = (v: unknown, places = 0): number => {
  const f = 10 ** places;
  return Math.round(num(v) * f) / f;
};

const minutes = (ms: unknown): number => round(num(ms) / 60_000, 1);

const textOrNull = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : v == null ? null : String(v);

const ratio = (part: unknown, whole: unknown): number =>
  num(whole) > 0 ? round(num(part) / num(whole), 4) : 0;

/** The device a `session_start`'s props describe, or null when there was none. */
function deviceOf(props: unknown): Device | null {
  if (!props || typeof props !== "object") return null;
  const p = props as Record<string, unknown>;
  const label = (v: unknown) => (typeof v === "string" && v !== "" ? v : "Unknown");
  return { browser: label(p.browser), os: label(p.os), deviceType: label(p.deviceType) };
}

/**
 * Rows keyed by `day`, laid onto every day of the range oldest first — `shape` gets `undefined`
 * for a day without a row — so a `daily` array is dense over the range.
 */
function denseDaily<R extends { day: string }, T>(
  range: AnalyticsRange,
  rows: readonly R[],
  shape: (date: string, row: R | undefined) => T,
): T[] {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out: T[] = [];
  for (let d = range.since; d <= range.until; d = addDays(d, 1)) out.push(shape(d, byDay.get(d)));
  return out;
}

type Row = Record<string, unknown>;

async function query<T = Row>(q: SQL): Promise<T[]> {
  return (await db.execute(q)) as unknown as T[];
}

// ── SQL building blocks ──────────────────────────────────────────────────────────────────────────

const at = (iso: string): SQL => sql`${iso}::timestamptz`;

/** A timestamptz as the ISO string every answer carries. */
const isoSql = (expr: SQL): SQL =>
  sql`to_char(${expr} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** A timestamptz's UTC calendar day, `YYYY-MM-DD`. */
const daySql = (expr: SQL): SQL =>
  sql`to_char(date_trunc('day', ${expr} at time zone 'UTC'), 'YYYY-MM-DD')`;

/**
 * A numeric prop, or null when absent or not a number — a bad value must not fail the cast.
 * `key` is one of this module's literals, never input.
 */
const numProp = (key: string): SQL =>
  sql.raw(`case when jsonb_typeof(props->'${key}') = 'number' then (props->>'${key}')::float8 end`);

const AUTOMATIC_EVENTS_SQL = sql.raw(AUTOMATIC_EVENTS.map((n) => `'${n}'`).join(", "));

/** The agency's own address: a staff (`users`) row or the agency domain. False for null. */
const internalEmailSql = (email: SQL): SQL =>
  sql`coalesce(${email} like ${`%${INTERNAL_DOMAIN}`} or ${email} in (select lower(su.email) from users su), false)`;

/**
 * `(portal_user_id, client_id)`: the clients (`brands` rows) each portal login reaches — the set
 * `portalScope` resolves before narrowing: a brand grant's brand, a group grant's parent brand, and
 * a campaign grant's brand through its ad account. Restrictions are not applied: they hide what a
 * non-superadmin staff login sees, not what a client was given.
 */
const LOGIN_CLIENTS = sql`(
  select g.portal_user_id, b.id as client_id
  from portal_grants g
  join brands b on b.id = case g.scope when 'brand' then g.target_id when 'group' then g.parent_id end
  union
  select g.portal_user_id, ba.brand_id as client_id
  from portal_grants g
  join campaigns c on c.id = g.target_id
  join brand_accounts ba on ba.account_id = c.account_id
  where g.scope = 'campaign'
)`;

/** The logins a filter keeps, for figures counted per login (`alias` = a `portal_users` row). */
function loginScopeSql(s: Scope, alias: string): SQL {
  const pu = sql.raw(alias);
  return sql`${s.includeInternal ? sql`` : sql`and not ${internalEmailSql(sql`${pu}.email`)}`}
    ${
      s.clientId
        ? sql`and exists (select 1 from ${LOGIN_CLIENTS} lc where lc.portal_user_id = ${pu}.id and lc.client_id = ${s.clientId})`
        : sql``
    }`;
}

/** Whether an `app_events` row (`e`) is internal — see "Internal" above. */
const EVENT_INTERNAL = sql`(e.actor_kind = 'staff' or e.view_as_email is not null
  or ${internalEmailSql(sql`e.actor_email`)}
  or (e.name = 'report_email' and coalesce(e.props->>'scheduleId' in (
    select rs.id from portal_report_schedules rs join portal_users rpu on rpu.id = rs.portal_user_id
    where ${internalEmailSql(sql`rpu.email`)}), false)))`;

/** The filter's client on `app_events` rows (`e`) — see "Client filter" above. */
function eventClientSql(clientId: string | null): SQL {
  if (!clientId) return sql``;
  const reaching = sql`select lc.portal_user_id from ${LOGIN_CLIENTS} lc where lc.client_id = ${clientId}`;
  return sql`and (${clientId} = any(e.client_ids)
    or (e.name = 'report_email' and e.props->>'scheduleId' in (
      select rs.id from portal_report_schedules rs where rs.portal_user_id in (${reaching})))
    or (e.name = 'api_call' and e.surface = 'portal' and coalesce(e.view_as_email, e.actor_email) in (
      select pu.email from portal_users pu where pu.id in (${reaching}))))`;
}

/**
 * `app_events` in [from, to) under the filter's client, with the columns every read derives:
 * `actor`, `day`, `cur` (on or after `curFrom`) and `counted` (passes `includeInternal`). Internal
 * rows are flagged rather than dropped because the console-admin figures are made of them.
 */
function eventsSql(s: Scope, from: string, to: string, curFrom = from): SQL {
  return sql`
    select e.*, coalesce(e.actor_email, e.actor_id) as actor,
      ${daySql(sql`e.occurred_at`)} as day,
      e.occurred_at >= ${at(curFrom)} as cur,
      ${s.includeInternal ? sql`true` : sql`not ${EVENT_INTERNAL}`} as counted
    from app_events e
    where e.occurred_at >= ${at(from)} and e.occurred_at < ${at(to)}
      ${eventClientSql(s.clientId)}`;
}

/**
 * `portal_chat_turns` in [from, to) under the filter, with `asker` (the login, or for a preview the
 * admin — a preview is never the client's question), `internal`, `day`, `cur`, and `client_id`.
 *
 * A turn records the portal's brand: a Brand's global id `<owner clients.id>:<key>`, or a `brands`
 * id for campaigns under no board row. The owner can run several `brands` rows, so the client is the
 * one among them the asking login reaches (first by name), else the owner's first by name. A turn
 * that resolves to none keeps its raw brand id, which no `brands.id` filter matches.
 */
function turnsSql(s: Scope, from: string, to: string, curFrom = from): SQL {
  return sql`
    select t.* from (
      select t.id, t.portal_user_id, t.brand_id, t.question, t.error, t.cost_usd, t.tool_calls,
        t.viewed_by, t.created_at,
        ${daySql(sql`t.created_at`)} as day,
        t.created_at >= ${at(curFrom)} as cur,
        case when t.viewed_by is null then pu.email else coalesce(lower(vu.email), t.viewed_by) end as asker,
        (t.viewed_by is not null or ${internalEmailSql(sql`pu.email`)}) as internal,
        coalesce(
          (select b.id from brands b where b.id = t.brand_id),
          (select b.id from ${LOGIN_CLIENTS} lc join brands b on b.id = lc.client_id
            where lc.portal_user_id = t.portal_user_id and b.client_id = split_part(t.brand_id, ':', 1)
            order by b.name, b.id limit 1),
          (select b.id from brands b where b.client_id = split_part(t.brand_id, ':', 1)
            order by b.name, b.id limit 1),
          t.brand_id
        ) as client_id
      from portal_chat_turns t
      join portal_users pu on pu.id = t.portal_user_id
      left join users vu on vu.id = t.viewed_by
      where t.created_at >= ${at(from)} and t.created_at < ${at(to)}
    ) t
    where true
      ${s.includeInternal ? sql`` : sql`and not t.internal`}
      ${s.clientId ? sql`and t.client_id = ${s.clientId}` : sql``}`;
}

/** One figure: an aggregate over the `ev` rows matching `where` — compiled per period or per day. */
type Metric = readonly [aggregate: string, where: string];

const PORTAL = "counted and surface = 'portal'";

const METRICS = {
  activeUsers: ["count(distinct actor)", PORTAL],
  pageViews: ["count(*)", `${PORTAL} and name = 'page_view'`],
  reports: ["count(*)", "counted and name = 'report_generate'"],
  exports: ["count(*)", "counted and name in ('export_csv', 'export_xlsx', 'export_pdf')"],
  emailsSent: [
    "count(*)",
    "counted and name = 'report_email' and props->>'status' in ('sent', 'partial')",
  ],
  emailsFailed: ["count(*)", "counted and name = 'report_email' and props->>'status' = 'failed'"],
  consoleAdmins: ["count(distinct actor)", "actor_kind = 'staff'"],
  apiCalls: ["count(*)", "counted and name = 'api_call'"],
  apiErrors: ["count(*)", "counted and name = 'api_call' and ok = false"],
  apiP95Ms: [
    "percentile_cont(0.95) within group (order by duration_ms)",
    "counted and name = 'api_call'",
  ],
  jsErrors: ["count(*)", "counted and name = 'js_error'"],
} as const satisfies Record<string, Metric>;

type MetricName = keyof typeof METRICS;

/** `names` as select columns; `period` adds the `cur` split and a `<name>Prev` twin. */
function metricColumns(names: readonly MetricName[], period: boolean): SQL {
  const cols = names.flatMap((n) => {
    const [agg, where] = METRICS[n];
    return period
      ? [
          `coalesce(${agg} filter (where cur and ${where}), 0)::float8 as "${n}"`,
          `coalesce(${agg} filter (where not cur and ${where}), 0)::float8 as "${n}Prev"`,
        ]
      : [`coalesce(${agg} filter (where ${where}), 0)::float8 as "${n}"`];
  });
  return sql.raw(cols.join(",\n      "));
}

const delta = (row: Row | undefined, key: string, places = 0): Delta => ({
  value: round(row?.[key], places),
  previous: round(row?.[`${key}Prev`], places),
});

// ── Overview ─────────────────────────────────────────────────────────────────────────────────────

export interface AnalyticsOverview {
  range: AnalyticsRange;
  kpis: {
    activeUsers: Delta;
    activeClients: Delta;
    sessions: Delta;
    avgSessionMinutes: Delta;
    pageViews: Delta;
    aiQuestions: Delta;
    aiCostUsd: Delta;
    reportsGenerated: Delta;
    exports: Delta;
    scheduledEmailsSent: Delta;
    scheduledEmailsFailed: Delta;
    consoleActiveAdmins: Delta;
    apiCalls: Delta;
    apiErrorRate: Delta;
    apiP95Ms: Delta;
    jsErrors: Delta;
  };
  stickiness: { dau: number; wau: number; mau: number };
  daily: {
    date: string;
    activeUsers: number;
    sessions: number;
    pageViews: number;
    aiQuestions: number;
    reports: number;
    exports: number;
    apiErrors: number;
    jsErrors: number;
    consoleAdmins: number;
  }[];
  topClients: {
    clientId: string;
    name: string;
    activeUsers: number;
    sessions: number;
    minutes: number;
  }[];
  topFeatures: { name: string; count: number; users: number }[];
}

const OVERVIEW_KPIS = [
  "activeUsers",
  "pageViews",
  "reports",
  "exports",
  "emailsSent",
  "emailsFailed",
  "consoleAdmins",
  "apiCalls",
  "apiErrors",
  "apiP95Ms",
  "jsErrors",
] as const satisfies readonly MetricName[];

const DAILY_METRICS = [
  "activeUsers",
  "pageViews",
  "reports",
  "exports",
  "apiErrors",
  "jsErrors",
  "consoleAdmins",
] as const satisfies readonly MetricName[];

/** Sessions of the portal rows of `ev`, each with its first event and engaged time. */
const PORTAL_SESSIONS = sql`
  select session_id, min(occurred_at) as started,
    coalesce(sum(duration_ms) filter (where name = 'page_leave'), 0) as engaged_ms
  from ev where counted and surface = 'portal' and session_id is not null
  group by session_id`;

/** Under a client filter, an event's other client ids (a multi-client view) are not that client's. */
const clientUnnestFilter = (s: Scope): SQL => (s.clientId ? sql`and cid = ${s.clientId}` : sql``);

/**
 * The Overview tab's queries. KPIs compile `METRICS` once per period over one scan of both;
 * `avgSessionMinutes` = mean engaged minutes per session; `apiErrorRate` = failed / all
 * `api_call`s; AI figures come from `portal_chat_turns`. `stickiness` = distinct portal actors on
 * `until`, in the 7 and in the 30 days ending `until`. `topClients` = the 5 clients (from events'
 * `client_ids`) with the most active users, then engaged minutes; `topFeatures` = the 8 most
 * frequent feature events.
 */
function overviewQueries(w: Window, s: Scope) {
  const until = w.range.until;
  return {
    kpis: sql`
      with ev as (${eventsSql(s, w.prevStart, w.end, w.start)}),
      ss as (${PORTAL_SESSIONS}),
      cl as (
        select distinct ev.cur, cid from ev cross join unnest(ev.client_ids) as cid
        where ev.counted and ev.surface = 'portal' ${clientUnnestFilter(s)}
      )
      select ${metricColumns(OVERVIEW_KPIS, true)},
        (select count(*) from ss where started >= ${at(w.start)})::int as "sessions",
        (select count(*) from ss where started < ${at(w.start)})::int as "sessionsPrev",
        (select coalesce(avg(engaged_ms), 0) from ss where started >= ${at(w.start)})::float8 as "sessionMs",
        (select coalesce(avg(engaged_ms), 0) from ss where started < ${at(w.start)})::float8 as "sessionMsPrev",
        (select count(*) from cl where cur)::int as "activeClients",
        (select count(*) from cl where not cur)::int as "activeClientsPrev"
      from ev`,
    daily: sql`
      with ev as (${eventsSql(s, w.start, w.end)}),
      ss as (${PORTAL_SESSIONS})
      select d.*, coalesce(st.sessions, 0)::int as sessions
      from (select day, ${metricColumns(DAILY_METRICS, false)} from ev group by day) d
      left join (
        select ${daySql(sql`started`)} as day, count(*)::int as sessions from ss group by 1
      ) st using (day)`,
    stickiness: sql`
      select
        count(distinct actor) filter (where occurred_at >= ${at(midnight(until))})::int as dau,
        count(distinct actor) filter (where occurred_at >= ${at(midnight(addDays(until, -6)))})::int as wau,
        count(distinct actor)::int as mau
      from (${eventsSql(s, midnight(addDays(until, -29)), w.end)}) ev
      where ${sql.raw(PORTAL)}`,
    topClients: sql`
      with ev as (${eventsSql(s, w.start, w.end)})
      select cid as "clientId", coalesce(max(b.name), ${UNKNOWN_CLIENT}) as name,
        count(distinct ev.actor)::int as "activeUsers",
        count(distinct ev.session_id)::int as sessions,
        coalesce(sum(ev.duration_ms) filter (where ev.name = 'page_leave'), 0)::float8 as engaged_ms
      from ev cross join unnest(ev.client_ids) as cid
      left join brands b on b.id = cid
      where ev.counted and ev.surface = 'portal' ${clientUnnestFilter(s)}
      group by cid
      order by 3 desc, 5 desc, 2
      limit 5`,
    topFeatures: sql`
      select name, count(*)::int as count, count(distinct actor)::int as users
      from (${eventsSql(s, w.start, w.end)}) ev
      where counted and source = 'client' and name not in (${AUTOMATIC_EVENTS_SQL})
      group by name
      order by 2 desc, 1
      limit 8`,
    aiDaily: sql`
      select day, count(*)::int as questions, coalesce(sum(cost_usd), 0)::float8 as cost
      from (${turnsSql(s, w.prevStart, w.end)}) t
      group by day`,
  };
}

export async function fetchAnalyticsOverview(f: AnalyticsFilter): Promise<AnalyticsOverview> {
  const w = analyticsWindow(f);
  const q = overviewQueries(w, scopeOf(f));
  const [[k], daily, [stick], topClients, topFeatures, aiDaily] = await Promise.all([
    query(q.kpis),
    query<Row & { day: string }>(q.daily),
    query(q.stickiness),
    query(q.topClients),
    query(q.topFeatures),
    query<{ day: string; questions: unknown; cost: unknown }>(q.aiDaily),
  ]);
  return shapeOverview(w, { k, daily, stick, topClients, topFeatures, aiDaily });
}

function shapeOverview(
  w: Window,
  r: {
    k: Row | undefined;
    daily: (Row & { day: string })[];
    stick: Row | undefined;
    topClients: Row[];
    topFeatures: Row[];
    aiDaily: { day: string; questions: unknown; cost: unknown }[];
  },
): AnalyticsOverview {
  const ai = { cur: { q: 0, cost: 0 }, prev: { q: 0, cost: 0 } };
  for (const d of r.aiDaily) {
    const p = d.day >= w.range.since ? ai.cur : ai.prev;
    p.q += num(d.questions);
    p.cost += num(d.cost);
  }
  const aiByDay = r.aiDaily.filter((d) => d.day >= w.range.since);
  const aiOf = new Map(aiByDay.map((d) => [d.day, num(d.questions)]));
  const k = r.k;
  return {
    range: w.range,
    kpis: {
      activeUsers: delta(k, "activeUsers"),
      activeClients: delta(k, "activeClients"),
      sessions: delta(k, "sessions"),
      avgSessionMinutes: { value: minutes(k?.sessionMs), previous: minutes(k?.sessionMsPrev) },
      pageViews: delta(k, "pageViews"),
      aiQuestions: { value: ai.cur.q, previous: ai.prev.q },
      aiCostUsd: { value: round(ai.cur.cost, 4), previous: round(ai.prev.cost, 4) },
      reportsGenerated: delta(k, "reports"),
      exports: delta(k, "exports"),
      scheduledEmailsSent: delta(k, "emailsSent"),
      scheduledEmailsFailed: delta(k, "emailsFailed"),
      consoleActiveAdmins: delta(k, "consoleAdmins"),
      apiCalls: delta(k, "apiCalls"),
      apiErrorRate: {
        value: ratio(k?.apiErrors, k?.apiCalls),
        previous: ratio(k?.apiErrorsPrev, k?.apiCallsPrev),
      },
      apiP95Ms: delta(k, "apiP95Ms"),
      jsErrors: delta(k, "jsErrors"),
    },
    stickiness: { dau: num(r.stick?.dau), wau: num(r.stick?.wau), mau: num(r.stick?.mau) },
    daily: denseDaily(w.range, r.daily, (date, d) => ({
      date,
      activeUsers: num(d?.activeUsers),
      sessions: num(d?.sessions),
      pageViews: num(d?.pageViews),
      aiQuestions: aiOf.get(date) ?? 0,
      reports: num(d?.reports),
      exports: num(d?.exports),
      apiErrors: num(d?.apiErrors),
      jsErrors: num(d?.jsErrors),
      consoleAdmins: num(d?.consoleAdmins),
    })),
    topClients: r.topClients.map((c) => ({
      clientId: String(c.clientId),
      name: String(c.name),
      activeUsers: num(c.activeUsers),
      sessions: num(c.sessions),
      minutes: minutes(c.engaged_ms),
    })),
    topFeatures: r.topFeatures.map((t) => ({
      name: String(t.name),
      count: num(t.count),
      users: num(t.users),
    })),
  };
}

// ── People ───────────────────────────────────────────────────────────────────────────────────────

export type PeopleKind = "client" | "staff" | "all";

export interface AnalyticsPerson {
  email: string;
  name: string | null;
  kind: "client" | "staff";
  internal: boolean;
  status: string | null;
  clients: { id: string; name: string }[];
  invitedAt: string | null;
  firstSeen: string | null;
  lastSeen: string | null;
  activeDays: number;
  sessions: number;
  pageViews: number;
  minutes: number;
  aiQuestions: number;
  reports: number;
  exports: number;
  errors: number;
  lastPath: string | null;
  device: Device | null;
}

export interface AnalyticsClientUsage {
  clientId: string;
  name: string;
  users: number;
  activeUsers: number;
  sessions: number;
  pageViews: number;
  minutes: number;
  aiQuestions: number;
  reports: number;
  exports: number;
  lastActive: string | null;
  topPage: string | null;
}

export interface AnalyticsPeople {
  range: AnalyticsRange;
  users: AnalyticsPerson[];
  clients: AnalyticsClientUsage[];
}

/**
 * The People tab's queries.
 *
 * `users`: every portal login (`kind 'client'`; under a client filter, those that can reach it) and
 * every staff actor with an event in the range. `firstSeen`, `lastSeen`, `lastPath` and `device`
 * describe the person, so they are all-time: `lastSeen` is the later of their newest event and the
 * portal's own `last_seen_at`, which predates tracking. Every count is in the range, under the
 * client filter, and by actor kind — an address that is both a login and a staff user is two rows,
 * each with its own activity. `errors` = their `js_error` + `client_api_error` (what their browser
 * hit; a failed `api_call` the browser saw is already one of those). `aiQuestions` = a login's own
 * turns, or the turns a staff user ran while previewing.
 *
 * `clients`: every `brands` row (one, under a client filter). `users` = logins that reach it,
 * internal ones only with `includeInternal`; the rest are portal figures from events carrying its
 * id. `lastActive` is the newest such event in the range; `topPage` its most viewed path.
 */
function peopleQueries(w: Window, s: Scope) {
  const own = sql`e.actor_kind = p.kind and e.actor_email = p.email`;
  return {
    directory: sql`
      with ev as (${eventsSql(s, w.start, w.end)}),
      people as (
        select 'client' as kind, pu.email, pu.name, pu.status, pu.id as login_id,
          ${isoSql(sql`pu.created_at`)} as invited_at, pu.last_seen_at,
          ${internalEmailSql(sql`pu.email`)} as internal
        from portal_users pu
        where true ${s.clientId ? loginScopeSql({ includeInternal: true, clientId: s.clientId }, "pu") : sql``}
        union all
        select 'staff', a.email, u.name, u.status, null, null, null, true
        from (select distinct actor_email as email from ev where actor_kind = 'staff' and actor_email is not null) a
        left join users u on lower(u.email) = a.email
      )
      select p.kind, p.email, p.name, p.status, p.invited_at as "invitedAt", p.internal,
        coalesce((
          select json_agg(json_build_object('id', b.id, 'name', b.name) order by b.name, b.id)
          from ${LOGIN_CLIENTS} lc join brands b on b.id = lc.client_id
          where lc.portal_user_id = p.login_id
        ), '[]'::json) as clients,
        ${isoSql(sql`fs.occurred_at`)} as "firstSeen",
        ${isoSql(sql`greatest(ls.occurred_at, p.last_seen_at)`)} as "lastSeen",
        lp.path as "lastPath",
        dv.props as device
      from people p
      left join lateral (
        select e.occurred_at from app_events e where ${own} order by e.occurred_at asc limit 1
      ) fs on true
      left join lateral (
        select e.occurred_at from app_events e where ${own} order by e.occurred_at desc limit 1
      ) ls on true
      left join lateral (
        select e.path from app_events e where ${own} and e.path is not null
        order by e.occurred_at desc limit 1
      ) lp on true
      left join lateral (
        select e.props from app_events e where ${own} and e.name = 'session_start'
        order by e.occurred_at desc limit 1
      ) dv on true`,
    activity: sql`
      select actor_kind as kind, actor_email as email,
        count(distinct day)::int as "activeDays",
        count(distinct session_id)::int as sessions,
        count(*) filter (where name = 'page_view')::int as "pageViews",
        coalesce(sum(duration_ms) filter (where name = 'page_leave'), 0)::float8 as engaged_ms,
        count(*) filter (where name = 'report_generate')::int as reports,
        count(*) filter (where name in ('export_csv', 'export_xlsx', 'export_pdf'))::int as exports,
        count(*) filter (where name in ('js_error', 'client_api_error'))::int as errors
      from (${eventsSql(s, w.start, w.end)}) ev
      where actor_kind in ('client', 'staff') and actor_email is not null
      group by 1, 2`,
    ai: sql`
      select case when viewed_by is null then 'client' else 'staff' end as kind, asker as email,
        count(*)::int as questions
      from (${turnsSql({ includeInternal: true, clientId: s.clientId }, w.start, w.end)}) t
      group by 1, 2`,
    clients: sql`
      with ev as (${eventsSql(s, w.start, w.end)}),
      ce as (
        select cid as client_id, ev.actor, ev.session_id, ev.name, ev.path, ev.duration_ms, ev.occurred_at
        from ev cross join unnest(ev.client_ids) as cid
        where ev.counted and ev.surface = 'portal' ${clientUnnestFilter(s)}
      ),
      agg as (
        select client_id,
          count(distinct actor) as active_users,
          count(distinct session_id) as sessions,
          count(*) filter (where name = 'page_view') as page_views,
          coalesce(sum(duration_ms) filter (where name = 'page_leave'), 0) as engaged_ms,
          count(*) filter (where name = 'report_generate') as reports,
          count(*) filter (where name in ('export_csv', 'export_xlsx', 'export_pdf')) as exports,
          max(occurred_at) as last_active,
          mode() within group (order by path) filter (where name = 'page_view' and path is not null) as top_page
        from ce group by client_id
      ),
      ai as (
        select client_id, count(*) as questions
        from (${turnsSql(s, w.start, w.end)}) t group by client_id
      )
      select b.id as "clientId", b.name,
        (select count(distinct lc.portal_user_id) from ${LOGIN_CLIENTS} lc
          join portal_users pu on pu.id = lc.portal_user_id
          where lc.client_id = b.id ${loginScopeSql({ includeInternal: s.includeInternal, clientId: null }, "pu")})::int as users,
        coalesce(a.active_users, 0)::int as "activeUsers",
        coalesce(a.sessions, 0)::int as sessions,
        coalesce(a.page_views, 0)::int as "pageViews",
        coalesce(a.engaged_ms, 0)::float8 as engaged_ms,
        coalesce(ai.questions, 0)::int as "aiQuestions",
        coalesce(a.reports, 0)::int as reports,
        coalesce(a.exports, 0)::int as exports,
        ${isoSql(sql`a.last_active`)} as "lastActive",
        a.top_page as "topPage"
      from brands b
      left join agg a on a.client_id = b.id
      left join ai on ai.client_id = b.id
      ${s.clientId ? sql`where b.id = ${s.clientId}` : sql``}
      order by 4 desc, 5 desc, lower(b.name), b.id`,
  };
}

export async function fetchAnalyticsPeople(
  f: AnalyticsFilter & { kind?: PeopleKind },
): Promise<AnalyticsPeople> {
  const w = analyticsWindow(f);
  const s = scopeOf(f);
  const q = peopleQueries(w, s);
  const [directory, activity, ai, clients] = await Promise.all([
    query(q.directory),
    query(q.activity),
    query(q.ai),
    query(q.clients),
  ]);
  return shapePeople(w, s, f.kind ?? "all", { directory, activity, ai, clients });
}

function shapePeople(
  w: Window,
  s: Scope,
  kind: PeopleKind,
  r: { directory: Row[]; activity: Row[]; ai: Row[]; clients: Row[] },
): AnalyticsPeople {
  const key = (row: Row) => `${String(row.kind)}:${String(row.email)}`;
  const activity = new Map(r.activity.map((a) => [key(a), a]));
  const ai = new Map(r.ai.map((a) => [key(a), num(a.questions)]));
  const users: AnalyticsPerson[] = r.directory
    // Asking for staff is asking for internal people; otherwise the switch decides.
    .filter(
      (p) =>
        (kind === "all" || p.kind === kind) &&
        (!p.internal || s.includeInternal || kind === "staff"),
    )
    .map((p) => {
      const a = activity.get(key(p));
      const clients = Array.isArray(p.clients) ? (p.clients as { id: string; name: string }[]) : [];
      return {
        email: String(p.email),
        name: textOrNull(p.name),
        kind: p.kind === "staff" ? "staff" : "client",
        internal: Boolean(p.internal),
        status: textOrNull(p.status),
        clients: clients.map((c) => ({ id: String(c.id), name: String(c.name) })),
        invitedAt: textOrNull(p.invitedAt),
        firstSeen: textOrNull(p.firstSeen),
        lastSeen: textOrNull(p.lastSeen),
        activeDays: num(a?.activeDays),
        sessions: num(a?.sessions),
        pageViews: num(a?.pageViews),
        minutes: minutes(a?.engaged_ms),
        aiQuestions: ai.get(key(p)) ?? 0,
        reports: num(a?.reports),
        exports: num(a?.exports),
        errors: num(a?.errors),
        lastPath: textOrNull(p.lastPath),
        device: deviceOf(p.device),
      };
    });
  users.sort(
    (a, b) =>
      (b.lastSeen ?? "").localeCompare(a.lastSeen ?? "") ||
      a.email.localeCompare(b.email) ||
      a.kind.localeCompare(b.kind),
  );

  return {
    range: w.range,
    users,
    clients: r.clients.map((c) => ({
      clientId: String(c.clientId),
      name: String(c.name),
      users: num(c.users),
      activeUsers: num(c.activeUsers),
      sessions: num(c.sessions),
      pageViews: num(c.pageViews),
      minutes: minutes(c.engaged_ms),
      aiQuestions: num(c.aiQuestions),
      reports: num(c.reports),
      exports: num(c.exports),
      lastActive: textOrNull(c.lastActive),
      topPage: textOrNull(c.topPage),
    })),
  };
}

// ── One person's timeline ────────────────────────────────────────────────────────────────────────

export interface TimelineEvent {
  at: string;
  name: string;
  surface: string;
  path: string | null;
  op: string | null;
  durationMs: number | null;
  ok: boolean | null;
  errorCode: string | null;
  props: Record<string, unknown>;
  viewAs: string | null;
}

export interface AnalyticsTimeline {
  user: { email: string; name: string | null; kind: "client" | "staff" };
  sessions: {
    sessionId: string | null;
    start: string;
    end: string;
    minutes: number;
    device: Device | null;
    events: TimelineEvent[];
  }[];
  ai: { at: string; brandId: string; question: string; error: string | null; costUsd: number }[];
}

const TIMELINE_DEFAULT_LIMIT = 500;
export const TIMELINE_MAX_LIMIT = 2000;

/**
 * Everything one address did in the last `days` UTC days: its newest `limit` events (as either
 * actor kind — an address that is a login and a staff user is one person), and its AI questions:
 * its own as a login, plus those it ran previewing a client. Events recorded while an admin
 * previewed this login are the admin's, so they appear on the admin's timeline, not here.
 */
function timelineQueries(email: string, from: string, limit: number) {
  return {
    who: sql`
      select
        (select json_build_object('name', name) from portal_users where email = ${email}) as login,
        (select json_build_object('name', name) from users where lower(email) = ${email}) as staff,
        (select actor_kind from app_events where actor_email = ${email}
          order by occurred_at desc limit 1) as last_kind`,
    events: sql`
      with mine as (
        select e.* from app_events e
        where e.actor_email = ${email} and e.occurred_at >= ${at(from)}
        order by e.occurred_at desc, e.id desc
        limit ${limit}
      ),
      dev as (
        select distinct on (s.session_id) s.session_id, s.props
        from app_events s
        where s.name = 'session_start'
          and s.session_id in (select session_id from mine where session_id is not null)
        order by s.session_id, s.occurred_at
      )
      select ${isoSql(sql`m.occurred_at`)} as at, m.name, m.surface, m.path, m.op,
        m.duration_ms as "durationMs", m.ok, m.error_code as "errorCode", m.props,
        m.view_as_email as "viewAs", m.session_id as "sessionId",
        to_char(date_trunc('hour', m.occurred_at at time zone 'UTC'), 'YYYY-MM-DD"T"HH24') as hour,
        dev.props as device
      from mine m left join dev on dev.session_id = m.session_id
      order by m.occurred_at desc, m.id desc`,
    ai: sql`
      select ${isoSql(sql`t.created_at`)} as at, t.brand_id as "brandId", t.question, t.error,
        t.cost_usd::float8 as "costUsd"
      from portal_chat_turns t
      join portal_users pu on pu.id = t.portal_user_id
      left join users vu on vu.id = t.viewed_by
      where t.created_at >= ${at(from)}
        and ((pu.email = ${email} and t.viewed_by is null) or lower(vu.email) = ${email})
      order by t.created_at desc
      limit ${limit}`,
  };
}

export async function fetchAnalyticsUserTimeline(input: {
  email: string;
  days?: number;
  limit?: number;
}): Promise<AnalyticsTimeline> {
  const email = input.email.trim().toLowerCase();
  const days = Math.min(Math.max(input.days ?? DEFAULT_DAYS, 1), MAX_DAYS);
  const limit = Math.min(Math.max(input.limit ?? TIMELINE_DEFAULT_LIMIT, 1), TIMELINE_MAX_LIMIT);
  const today = new Date().toISOString().slice(0, 10);
  const q = timelineQueries(email, midnight(addDays(today, -(days - 1))), limit);
  const [[who], events, ai] = await Promise.all([query(q.who), query(q.events), query(q.ai)]);
  return shapeTimeline(email, { who, events, ai });
}

function shapeTimeline(
  email: string,
  r: { who: Row | undefined; events: Row[]; ai: Row[] },
): AnalyticsTimeline {
  const login = r.who?.login as { name: string | null } | null | undefined;
  const staff = r.who?.staff as { name: string | null } | null | undefined;
  // A staff user is labelled staff even when they also hold a portal login: the person is internal.
  const kind: "client" | "staff" = staff
    ? "staff"
    : login
      ? "client"
      : r.who?.last_kind === "staff"
        ? "staff"
        : "client";

  // Rows arrive newest first. Server events have no tab session, so they group by UTC hour.
  const groups = new Map<
    string,
    { sessionId: string | null; device: Device | null; engagedMs: number; events: TimelineEvent[] }
  >();
  for (const e of r.events) {
    const sessionId = textOrNull(e.sessionId);
    const groupKey = sessionId ? `s:${sessionId}` : `h:${String(e.hour)}`;
    let g = groups.get(groupKey);
    if (!g) {
      g = { sessionId, device: deviceOf(e.device), engagedMs: 0, events: [] };
      groups.set(groupKey, g);
    }
    if (e.name === "page_leave") g.engagedMs += num(e.durationMs);
    g.events.push({
      at: String(e.at),
      name: String(e.name),
      surface: String(e.surface),
      path: textOrNull(e.path),
      op: textOrNull(e.op),
      durationMs: e.durationMs == null ? null : num(e.durationMs),
      ok: typeof e.ok === "boolean" ? e.ok : null,
      errorCode: textOrNull(e.errorCode),
      props: e.props && typeof e.props === "object" ? (e.props as Record<string, unknown>) : {},
      viewAs: textOrNull(e.viewAs),
    });
  }
  const sessions = [...groups.values()]
    .map((g) => {
      const events = g.events.reverse();
      return {
        sessionId: g.sessionId,
        start: events[0].at,
        end: events[events.length - 1].at,
        minutes: minutes(g.engagedMs),
        device: g.device,
        events,
      };
    })
    .sort((a, b) => b.start.localeCompare(a.start));

  return {
    user: { email, name: textOrNull(staff?.name ?? login?.name), kind },
    sessions,
    ai: r.ai.map((t) => ({
      at: String(t.at),
      brandId: String(t.brandId),
      question: String(t.question),
      error: textOrNull(t.error),
      costUsd: round(t.costUsd, 4),
    })),
  };
}

// ── Usage ────────────────────────────────────────────────────────────────────────────────────────

export interface AnalyticsUsage {
  range: AnalyticsRange;
  features: {
    name: string;
    count: number;
    users: number;
    clients: number;
    daily: { date: string; count: number }[];
  }[];
  pages: {
    path: string;
    surface: "portal" | "console";
    views: number;
    users: number;
    avgSeconds: number;
  }[];
  funnel: {
    invited: number;
    activated: number;
    signedIn: number;
    returned7d: number;
    usedAi: number;
    usedReports: number;
  };
  ai: {
    questions: number;
    users: number;
    costUsd: number;
    failed: number;
    byClient: { clientId: string; name: string; questions: number; costUsd: number }[];
    daily: { date: string; questions: number; costUsd: number }[];
    recent: {
      at: string;
      email: string;
      brandId: string;
      question: string;
      error: string | null;
      costUsd: number;
    }[];
    tools: { name: string; count: number }[];
  };
  reports: {
    generated: number;
    templatesSaved: number;
    schedulesActive: number;
    emailsSent: number;
    emailsFailed: number;
    exportsCsv: number;
    exportsXlsx: number;
    exportsPdf: number;
  };
  hints: { text: string; opens: number; users: number }[];
}

/**
 * The Usage tab's queries.
 *
 * - `features`: every feature event (see "Features" above) with its distinct actors and clients.
 * - `pages`: `page_view` counts and viewers per normalised path and surface; `avgSeconds` = the mean
 *   visible time of its `page_leave`s.
 * - `funnel`: a cohort — the logins CREATED in the range (internal ones only with
 *   `includeInternal`; under a client filter, those that reach it). Each later step counts the
 *   cohort to date: `activated` = status approved; `signedIn` = any own portal event, or a
 *   `last_seen_at` (stamped by the portal transport on real use, so pre-tracking sign-ins count);
 *   `returned7d` = own events on >= 2 UTC days within 7×24h of their first; `usedAi` = >= 1 own
 *   question; `usedReports` = a `report_generate`, a saved template or a schedule.
 * - `ai`: turns per "Internal"/client rules; `users` = distinct askers; `failed` = turns with an
 *   error; `tools` = the `name` of every `tool_calls` entry.
 * - `reports`: event counts in the range; `templatesSaved` = templates created in the range and
 *   `schedulesActive` = schedules active now, both owned by the logins the filter keeps.
 * - `hints`: `hint_open` per hint text.
 */
function usageQueries(w: Window, s: Scope) {
  const ev = eventsSql(s, w.start, w.end);
  const turns = turnsSql(s, w.start, w.end);
  const own = (alias: string) =>
    sql`e.actor_kind = 'client' and e.actor_email = ${sql.raw(alias)}.email`;
  return {
    features: sql`
      select ev.name, ev.day, grouping(ev.day) as whole,
        count(distinct ev.id)::int as count,
        count(distinct ev.actor)::int as users,
        count(distinct cid)::int as clients
      from (${ev}) ev
      left join lateral unnest(ev.client_ids) as cid on ${s.clientId ? sql`cid = ${s.clientId}` : sql`true`}
      where ev.counted and ev.source = 'client' and ev.name not in (${AUTOMATIC_EVENTS_SQL})
      group by grouping sets ((ev.name), (ev.name, ev.day))`,
    pages: sql`
      select path, surface,
        count(*) filter (where name = 'page_view')::int as views,
        count(distinct actor) filter (where name = 'page_view')::int as users,
        coalesce(avg(duration_ms) filter (where name = 'page_leave'), 0)::float8 as avg_ms
      from (${ev}) ev
      where counted and path is not null and surface in ('portal', 'console')
        and name in ('page_view', 'page_leave')
      group by path, surface
      order by 3 desc, 1, 2`,
    funnel: sql`
      with cohort as (
        select pu.id, pu.email, pu.status, pu.last_seen_at,
          (select min(e.occurred_at) from app_events e where ${own("pu")}) as first_at
        from portal_users pu
        where pu.created_at >= ${at(w.start)} and pu.created_at < ${at(w.end)}
          ${loginScopeSql(s, "pu")}
      )
      select
        count(*)::int as invited,
        count(*) filter (where c.status = 'approved')::int as activated,
        count(*) filter (where c.first_at is not null or c.last_seen_at is not null)::int as "signedIn",
        count(*) filter (where (
          select count(distinct date_trunc('day', e.occurred_at at time zone 'UTC'))
          from app_events e
          where ${own("c")} and e.occurred_at < c.first_at + interval '7 days'
        ) >= 2)::int as "returned7d",
        count(*) filter (where exists (
          select 1 from portal_chat_turns t where t.portal_user_id = c.id and t.viewed_by is null
        ))::int as "usedAi",
        count(*) filter (where
          exists (select 1 from app_events e where ${own("c")} and e.name = 'report_generate')
          or exists (select 1 from portal_report_templates rt where rt.portal_user_id = c.id)
          or exists (select 1 from portal_report_schedules rs where rs.portal_user_id = c.id)
        )::int as "usedReports"
      from cohort c`,
    aiTotals: sql`
      select
        case when grouping(t.client_id) = 0 then 'client' when grouping(t.day) = 0 then 'day' else 'all' end as level,
        t.client_id, t.day, max(b.name) as name,
        count(*)::int as questions,
        coalesce(sum(t.cost_usd), 0)::float8 as cost,
        count(distinct t.asker)::int as users,
        count(*) filter (where t.error is not null)::int as failed
      from (${turns}) t
      left join brands b on b.id = t.client_id
      group by grouping sets ((), (t.client_id), (t.day))`,
    aiRecent: sql`
      select ${isoSql(sql`t.created_at`)} as at, t.asker as email, t.brand_id as "brandId",
        t.question, t.error, t.cost_usd::float8 as "costUsd"
      from (${turns}) t
      order by t.created_at desc
      limit 50`,
    aiTools: sql`
      select tc->>'name' as name, count(*)::int as count
      from (${turns}) t
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(t.tool_calls) = 'array' then t.tool_calls else '[]'::jsonb end
      ) as tc
      where tc->>'name' is not null
      group by 1
      order by 2 desc, 1`,
    reports: sql`
      select
        count(*) filter (where name = 'report_generate')::int as generated,
        count(*) filter (where name = 'report_email' and props->>'status' in ('sent', 'partial'))::int as "emailsSent",
        count(*) filter (where name = 'report_email' and props->>'status' = 'failed')::int as "emailsFailed",
        count(*) filter (where name = 'export_csv')::int as "exportsCsv",
        count(*) filter (where name = 'export_xlsx')::int as "exportsXlsx",
        count(*) filter (where name = 'export_pdf')::int as "exportsPdf",
        (select count(*) from portal_report_templates rt join portal_users pu on pu.id = rt.portal_user_id
          where rt.created_at >= ${at(w.start)} and rt.created_at < ${at(w.end)}
            ${loginScopeSql(s, "pu")})::int as "templatesSaved",
        (select count(*) from portal_report_schedules rs join portal_users pu on pu.id = rs.portal_user_id
          where rs.active ${loginScopeSql(s, "pu")})::int as "schedulesActive"
      from (${ev}) ev
      where counted and name in ('report_generate', 'report_email', 'export_csv', 'export_xlsx', 'export_pdf')`,
    hints: sql`
      select props->>'text' as text, count(*)::int as opens, count(distinct actor)::int as users
      from (${ev}) ev
      where counted and name = 'hint_open' and coalesce(props->>'text', '') <> ''
      group by 1
      order by 2 desc, 1
      limit ${TABLE_LIMIT}`,
  };
}

export async function fetchAnalyticsUsage(f: AnalyticsFilter): Promise<AnalyticsUsage> {
  const w = analyticsWindow(f);
  const q = usageQueries(w, scopeOf(f));
  const [features, pages, [funnel], aiTotals, aiRecent, aiTools, [reports], hints] =
    await Promise.all([
      query(q.features),
      query(q.pages),
      query(q.funnel),
      query(q.aiTotals),
      query(q.aiRecent),
      query(q.aiTools),
      query(q.reports),
      query(q.hints),
    ]);
  return shapeUsage(w, { features, pages, funnel, aiTotals, aiRecent, aiTools, reports, hints });
}

function shapeUsage(
  w: Window,
  r: {
    features: Row[];
    pages: Row[];
    funnel: Row | undefined;
    aiTotals: Row[];
    aiRecent: Row[];
    aiTools: Row[];
    reports: Row | undefined;
    hints: Row[];
  },
): AnalyticsUsage {
  const perDay = new Map<string, { day: string; count: unknown }[]>();
  for (const f of r.features) {
    if (num(f.whole) !== 0) continue;
    const name = String(f.name);
    const list = perDay.get(name) ?? [];
    list.push({ day: String(f.day), count: f.count });
    perDay.set(name, list);
  }
  const features = r.features
    .filter((f) => num(f.whole) !== 0)
    .map((f) => ({
      name: String(f.name),
      count: num(f.count),
      users: num(f.users),
      clients: num(f.clients),
      daily: denseDaily(w.range, perDay.get(String(f.name)) ?? [], (date, d) => ({
        date,
        count: num(d?.count),
      })),
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const all = r.aiTotals.find((t) => t.level === "all");
  const aiDays = r.aiTotals
    .filter((t) => t.level === "day")
    .map((t): Row & { day: string } => ({ ...t, day: String(t.day) }));

  return {
    range: w.range,
    features,
    pages: r.pages.map((p) => ({
      path: String(p.path),
      surface: p.surface === "console" ? "console" : "portal",
      views: num(p.views),
      users: num(p.users),
      avgSeconds: round(num(p.avg_ms) / 1000, 1),
    })),
    funnel: {
      invited: num(r.funnel?.invited),
      activated: num(r.funnel?.activated),
      signedIn: num(r.funnel?.signedIn),
      returned7d: num(r.funnel?.returned7d),
      usedAi: num(r.funnel?.usedAi),
      usedReports: num(r.funnel?.usedReports),
    },
    ai: {
      questions: num(all?.questions),
      users: num(all?.users),
      costUsd: round(all?.cost, 4),
      failed: num(all?.failed),
      byClient: r.aiTotals
        .filter((t) => t.level === "client")
        .map((t) => ({
          clientId: String(t.client_id),
          name: textOrNull(t.name) ?? UNKNOWN_CLIENT,
          questions: num(t.questions),
          costUsd: round(t.cost, 4),
        }))
        .sort((a, b) => b.questions - a.questions || a.name.localeCompare(b.name)),
      daily: denseDaily(w.range, aiDays, (date, d) => ({
        date,
        questions: num(d?.questions),
        costUsd: round(d?.cost, 4),
      })),
      recent: r.aiRecent.map((t) => ({
        at: String(t.at),
        email: String(t.email),
        brandId: String(t.brandId),
        question: String(t.question),
        error: textOrNull(t.error),
        costUsd: round(t.costUsd, 4),
      })),
      tools: r.aiTools.map((t) => ({ name: String(t.name), count: num(t.count) })),
    },
    reports: {
      generated: num(r.reports?.generated),
      templatesSaved: num(r.reports?.templatesSaved),
      schedulesActive: num(r.reports?.schedulesActive),
      emailsSent: num(r.reports?.emailsSent),
      emailsFailed: num(r.reports?.emailsFailed),
      exportsCsv: num(r.reports?.exportsCsv),
      exportsXlsx: num(r.reports?.exportsXlsx),
      exportsPdf: num(r.reports?.exportsPdf),
    },
    hints: r.hints.map((h) => ({ text: String(h.text), opens: num(h.opens), users: num(h.users) })),
  };
}

// ── Health ───────────────────────────────────────────────────────────────────────────────────────

export interface AnalyticsHealth {
  range: AnalyticsRange;
  api: {
    op: string;
    surface: string;
    calls: number;
    errors: number;
    errorRate: number;
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
  }[];
  apiErrors: { op: string; errorCode: string; count: number; users: number; lastAt: string }[];
  jsErrors: {
    message: string;
    count: number;
    users: number;
    lastAt: string;
    path: string | null;
    browser: string | null;
    stack: string | null;
  }[];
  pages: {
    path: string;
    loads: number;
    ttfbP50: number | null;
    loadP50: number | null;
    lcpP75: number | null;
    clsP75: number | null;
  }[];
  devices: {
    browsers: { name: string; count: number }[];
    os: { name: string; count: number }[];
    deviceTypes: { name: string; count: number }[];
    timezones: { name: string; count: number }[];
  };
  daily: { date: string; apiCalls: number; apiErrors: number; jsErrors: number; p95Ms: number }[];
}

/** How many names each device breakdown lists; the rest are a long tail of one-offs. */
const DEVICE_LIMIT = 20;

/**
 * The Health tab's queries, over both surfaces (console rows only with `includeInternal`, since
 * every console actor is staff).
 *
 * - `api`: every op's `api_call` timings; an error is `ok = false` (the transport's envelope code).
 * - `apiErrors`: failed `api_call`s by op and code, merged with the browser's `client_api_error`s
 *   by `props.op`/`props.code`. The browser reports only transport failures, and the one code both
 *   sides can record for the same call is `internal` (a 500 from a throw), so that code is taken
 *   from the server side only.
 * - `jsErrors`: by message; `path`, `stack` and `browser` (from its session's `session_start`) are
 *   the latest occurrence's.
 * - `pages`: `page_perf` percentiles in ms; `clsP75` in CLS units (the tracker sends CLS × 1000).
 * - `devices`: one count per session (`session_start`).
 */
function healthQueries(w: Window, s: Scope) {
  const ev = eventsSql(s, w.start, w.end);
  return {
    api: sql`
      select op, surface, count(*)::int as calls,
        count(*) filter (where ok = false)::int as errors,
        coalesce(percentile_cont(0.5) within group (order by duration_ms), 0)::float8 as "p50Ms",
        coalesce(percentile_cont(0.95) within group (order by duration_ms), 0)::float8 as "p95Ms",
        coalesce(max(duration_ms), 0)::int as "maxMs"
      from (${ev}) ev
      where counted and name = 'api_call' and op is not null
      group by op, surface
      order by 3 desc, 1, 2`,
    apiErrors: sql`
      select op, error_code as "errorCode", count(*)::int as count,
        count(distinct actor)::int as users, ${isoSql(sql`max(occurred_at)`)} as "lastAt"
      from (
        select op, coalesce(error_code, 'unknown') as error_code, actor, occurred_at
        from (${ev}) ev where counted and name = 'api_call' and ok = false
        union all
        select coalesce(props->>'op', 'unknown'), coalesce(props->>'code', 'unknown'), actor, occurred_at
        from (${ev}) ev
        where counted and name = 'client_api_error' and coalesce(props->>'code', '') <> 'internal'
      ) x
      group by 1, 2
      order by 3 desc, max(occurred_at) desc
      limit ${TABLE_LIMIT}`,
    jsErrors: sql`
      with errs as (
        select * from (${ev}) ev where counted and name = 'js_error'
      ),
      dev as (
        select distinct on (s.session_id) s.session_id, s.props->>'browser' as browser
        from app_events s
        where s.name = 'session_start'
          and s.session_id in (select session_id from errs where session_id is not null)
        order by s.session_id, s.occurred_at
      )
      select coalesce(nullif(e.props->>'message', ''), 'Unknown error') as message,
        count(*)::int as count, count(distinct e.actor)::int as users,
        ${isoSql(sql`max(e.occurred_at)`)} as "lastAt",
        (array_agg(e.path order by e.occurred_at desc))[1] as path,
        (array_agg(d.browser order by e.occurred_at desc))[1] as browser,
        (array_agg(e.props->>'stack' order by e.occurred_at desc))[1] as stack
      from errs e left join dev d on d.session_id = e.session_id
      group by 1
      order by 2 desc, max(e.occurred_at) desc
      limit ${TABLE_LIMIT}`,
    pages: sql`
      select path, count(*)::int as loads,
        percentile_cont(0.5) within group (order by ${numProp("ttfb")}) as "ttfbP50",
        percentile_cont(0.5) within group (order by ${numProp("load")}) as "loadP50",
        percentile_cont(0.75) within group (order by ${numProp("lcp")}) as "lcpP75",
        percentile_cont(0.75) within group (order by ${numProp("cls")}) as "clsP75"
      from (${ev}) ev
      where counted and name = 'page_perf' and path is not null
      group by path
      order by 2 desc, 1`,
    devices: sql`
      select d.kind, n.name, count(*)::int as count
      from (${ev}) ev
      cross join lateral (values
        ('browser', ev.props->>'browser'),
        ('os', ev.props->>'os'),
        ('deviceType', ev.props->>'deviceType'),
        ('timezone', ev.props->>'timezone')
      ) as d(kind, raw)
      cross join lateral (select coalesce(nullif(d.raw, ''), 'Unknown') as name) n
      where ev.counted and ev.name = 'session_start'
      group by d.kind, n.name
      order by 1, 3 desc, 2`,
    daily: sql`
      select day,
        count(*) filter (where name = 'api_call')::int as "apiCalls",
        count(*) filter (where name = 'api_call' and ok = false)::int as "apiErrors",
        count(*) filter (where name = 'js_error')::int as "jsErrors",
        coalesce(percentile_cont(0.95) within group (order by duration_ms)
          filter (where name = 'api_call'), 0)::float8 as "p95Ms"
      from (${ev}) ev
      where counted and name in ('api_call', 'js_error')
      group by day`,
  };
}

export async function fetchAnalyticsHealth(f: AnalyticsFilter): Promise<AnalyticsHealth> {
  const w = analyticsWindow(f);
  const q = healthQueries(w, scopeOf(f));
  const [api, apiErrors, jsErrors, pages, devices, daily] = await Promise.all([
    query(q.api),
    query(q.apiErrors),
    query(q.jsErrors),
    query(q.pages),
    query(q.devices),
    query<Row & { day: string }>(q.daily),
  ]);
  return shapeHealth(w, { api, apiErrors, jsErrors, pages, devices, daily });
}

function shapeHealth(
  w: Window,
  r: {
    api: Row[];
    apiErrors: Row[];
    jsErrors: Row[];
    pages: Row[];
    devices: Row[];
    daily: (Row & { day: string })[];
  },
): AnalyticsHealth {
  const nullableMs = (v: unknown) => (v == null ? null : round(v));
  const breakdown = (kind: string) =>
    r.devices
      .filter((d) => d.kind === kind)
      .slice(0, DEVICE_LIMIT)
      .map((d) => ({ name: String(d.name), count: num(d.count) }));
  return {
    range: w.range,
    api: r.api.map((a) => ({
      op: String(a.op),
      surface: String(a.surface),
      calls: num(a.calls),
      errors: num(a.errors),
      errorRate: ratio(a.errors, a.calls),
      p50Ms: round(a.p50Ms),
      p95Ms: round(a.p95Ms),
      maxMs: num(a.maxMs),
    })),
    apiErrors: r.apiErrors.map((e) => ({
      op: String(e.op),
      errorCode: String(e.errorCode),
      count: num(e.count),
      users: num(e.users),
      lastAt: String(e.lastAt),
    })),
    jsErrors: r.jsErrors.map((e) => ({
      message: String(e.message),
      count: num(e.count),
      users: num(e.users),
      lastAt: String(e.lastAt),
      path: textOrNull(e.path),
      browser: textOrNull(e.browser),
      stack: textOrNull(e.stack),
    })),
    pages: r.pages.map((p) => ({
      path: String(p.path),
      loads: num(p.loads),
      ttfbP50: nullableMs(p.ttfbP50),
      loadP50: nullableMs(p.loadP50),
      lcpP75: nullableMs(p.lcpP75),
      clsP75: p.clsP75 == null ? null : round(num(p.clsP75) / 1000, 3),
    })),
    devices: {
      browsers: breakdown("browser"),
      os: breakdown("os"),
      deviceTypes: breakdown("deviceType"),
      timezones: breakdown("timezone"),
    },
    daily: denseDaily(w.range, r.daily, (date, d) => ({
      date,
      apiCalls: num(d?.apiCalls),
      apiErrors: num(d?.apiErrors),
      jsErrors: num(d?.jsErrors),
      p95Ms: round(d?.p95Ms),
    })),
  };
}

// ── Live ─────────────────────────────────────────────────────────────────────────────────────────

export interface AnalyticsLive {
  activeNow: {
    email: string;
    name: string | null;
    kind: "client" | "staff";
    surface: string;
    path: string | null;
    lastAt: string;
    sessionId: string | null;
    viewAs: string | null;
  }[];
  recent: {
    at: string;
    email: string | null;
    name: string | null;
    surface: string;
    event: string;
    path: string | null;
    op: string | null;
    ok: boolean | null;
  }[];
}

/** "Now": an actor whose latest event is less than this old. */
const LIVE_WINDOW = "5 minutes";
const LIVE_RECENT = 100;

/**
 * Who is on DOT Analytics right now, and the latest events — unfiltered: a super admin watching
 * live wants everyone, staff included. One row per person and actor kind; its surface and
 * `viewAs` are the latest event's, its path and session the latest that had one.
 */
function liveQueries() {
  const nameOf = (alias: string) => {
    const e = sql.raw(alias);
    return sql`case ${e}.actor_kind
      when 'client' then (select pu.name from portal_users pu where pu.email = ${e}.actor_email)
      when 'staff' then (select u.name from users u where lower(u.email) = ${e}.actor_email)
    end`;
  };
  return {
    activeNow: sql`
      with now_ev as (
        select * from app_events
        where occurred_at > now() - ${LIVE_WINDOW}::interval
          and actor_kind in ('client', 'staff') and actor_email is not null
      )
      select * from (
        select distinct on (r.actor_kind, r.actor_email)
          r.actor_email as email, r.actor_kind as kind, ${nameOf("r")} as name, r.surface,
          (select x.path from now_ev x where x.actor_kind = r.actor_kind and x.actor_email = r.actor_email
            and x.path is not null order by x.occurred_at desc limit 1) as path,
          ${isoSql(sql`r.occurred_at`)} as "lastAt",
          (select x.session_id from now_ev x where x.actor_kind = r.actor_kind and x.actor_email = r.actor_email
            and x.session_id is not null order by x.occurred_at desc limit 1) as "sessionId",
          r.view_as_email as "viewAs"
        from now_ev r
        order by r.actor_kind, r.actor_email, r.occurred_at desc, r.id desc
      ) a
      order by "lastAt" desc, email`,
    recent: sql`
      select ${isoSql(sql`e.occurred_at`)} as at, e.actor_email as email, ${nameOf("e")} as name,
        e.surface, e.name as event, e.path, e.op, e.ok
      from (select * from app_events order by occurred_at desc, id desc limit ${LIVE_RECENT}) e
      order by e.occurred_at desc, e.id desc`,
  };
}

export async function fetchAnalyticsLive(): Promise<AnalyticsLive> {
  const q = liveQueries();
  const [activeNow, recent] = await Promise.all([query(q.activeNow), query(q.recent)]);
  return shapeLive({ activeNow, recent });
}

function shapeLive(r: { activeNow: Row[]; recent: Row[] }): AnalyticsLive {
  return {
    activeNow: r.activeNow.map((a) => ({
      email: String(a.email),
      name: textOrNull(a.name),
      kind: a.kind === "staff" ? "staff" : "client",
      surface: String(a.surface),
      path: textOrNull(a.path),
      lastAt: String(a.lastAt),
      sessionId: textOrNull(a.sessionId),
      viewAs: textOrNull(a.viewAs),
    })),
    recent: r.recent.map((e) => ({
      at: String(e.at),
      email: textOrNull(e.email),
      name: textOrNull(e.name),
      surface: String(e.surface),
      event: String(e.event),
      path: textOrNull(e.path),
      op: textOrNull(e.op),
      ok: typeof e.ok === "boolean" ? e.ok : null,
    })),
  };
}

// ── Admin activity ───────────────────────────────────────────────────────────────────────────────

export interface AnalyticsAdminActivity {
  range: AnalyticsRange;
  actions: { at: string; email: string; action: string; detail: string }[];
  byAdmin: { email: string; count: number }[];
  byAction: { action: string; count: number }[];
}

const ADMIN_ACTIONS_LIMIT = 500;

/**
 * `audit_log` in the range: the newest `ADMIN_ACTIONS_LIMIT` entries, and counts over ALL of them.
 * Every entry is a staff write, so `includeInternal` has nothing to exclude, and entries carry no
 * client id for `clientId` to match — both are ignored here.
 */
function adminActivityQueries(w: Window) {
  const inRange = sql`created_at >= ${at(w.start)} and created_at < ${at(w.end)}`;
  return {
    actions: sql`
      select ${isoSql(sql`created_at`)} as at, actor_email as email, action, detail
      from audit_log where ${inRange}
      order by created_at desc, id desc
      limit ${ADMIN_ACTIONS_LIMIT}`,
    counts: sql`
      select case when grouping(actor_email) = 0 then 'admin' else 'action' end as level,
        actor_email as email, action, count(*)::int as count
      from audit_log where ${inRange}
      group by grouping sets ((actor_email), (action))
      order by 4 desc, 2, 3`,
  };
}

export async function fetchAnalyticsAdminActivity(
  f: AnalyticsFilter,
): Promise<AnalyticsAdminActivity> {
  const w = analyticsWindow(f);
  const q = adminActivityQueries(w);
  const [actions, counts] = await Promise.all([query(q.actions), query(q.counts)]);
  return shapeAdminActivity(w, { actions, counts });
}

function shapeAdminActivity(
  w: Window,
  r: { actions: Row[]; counts: Row[] },
): AnalyticsAdminActivity {
  return {
    range: w.range,
    actions: r.actions.map((a) => ({
      at: String(a.at),
      email: String(a.email),
      action: String(a.action),
      detail: String(a.detail),
    })),
    byAdmin: r.counts
      .filter((c) => c.level === "admin")
      .map((c) => ({ email: String(c.email), count: num(c.count) })),
    byAction: r.counts
      .filter((c) => c.level === "action")
      .map((c) => ({ action: String(c.action), count: num(c.count) })),
  };
}
