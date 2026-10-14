import { lt } from "drizzle-orm";
import { db, schema } from "@/db/client";

/**
 * The one writer for `app_events` — DOT Analytics' product analytics (see the table's doc comment
 * in `src/db/schema.ts`).
 *
 * Three things feed it: the browser tracker's batches (`portalTrack` for a client's own events,
 * `trackConsoleEvents` for an admin's), the API transport timing each op it answers (`api_call`),
 * and the scheduled-report sweep (`report_email`). All of them go through the same in-memory queue,
 * flushed in multi-row inserts, because analytics must never break or slow what it observes: a
 * request never waits on this table, and a failed flush is logged and dropped instead of retried
 * into a struggling database. The cost is that the last couple of seconds of events are lost when
 * the process restarts — acceptable for usage numbers, which is all this is.
 *
 * Retention runs from here too: the web process is the one that is always up wherever this feature
 * is deployed (staging runs no sync worker), so the first flush of each UTC day prunes old rows.
 */

/** Ops whose own calls are events, not instrumentation — the transport never times them. */
export const PORTAL_TRACK_OP = "portalTrack";
export const CONSOLE_TRACK_OP = "trackConsoleEvents";

export type AppEventRow = typeof schema.appEvents.$inferInsert;

/** Who a batch of client events belongs to: a portal login, or a member of staff. */
export interface EventActor {
  kind: "client" | "staff";
  id: string;
  email: string;
}

// ── Validation ─────────────────────────────────────────────────────────────────────────────────

const NAME = /^[a-z][a-z0-9_]{1,47}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PROP_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
/** Deliberately loose: it only decides whether `viewAs` is kept, never who may do anything. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PAST_MS = 24 * 3_600_000;
const FUTURE_MS = 5 * 60_000;
const MAX_DURATION_MS = 86_400_000;
const MAX_PATH = 200;
const MAX_CLIENT_IDS = 20;
const MAX_CLIENT_ID = 64;
const MAX_ERROR_CODE = 64;
const MAX_PROPS = 20;
const MAX_PROP_STRING = 300;
/** `js_error` carries a stack trace, the one prop worth more than a sentence. */
const MAX_STACK = 2000;
const MAX_PROP_ITEMS = 20;
const MAX_PROP_ITEM = 100;
const MAX_EMAIL = 254;

export type PropValue = string | number | boolean | null | string[];

/** One browser event after validation — every field safe to store as it is. */
export interface CleanEvent {
  name: string;
  occurredAt: Date;
  sessionId: string;
  path: string | null;
  clientIds: string[];
  durationMs: number | null;
  ok: boolean | null;
  errorCode: string | null;
  props: Record<string, PropValue>;
  /** Only meaningful on `trackConsoleEvents`; the portal ingest ignores both. */
  viewAs: string | null;
  surface: "portal" | "console";
}

/**
 * Cap a string and strip NUL: Postgres refuses `\u0000` in `text` and in `jsonb`, and one such
 * character would fail the whole multi-row insert it rides in, taking its neighbours with it.
 */
const capped = (s: string, max: number): string => s.replaceAll("\u0000", "").slice(0, max);

/**
 * When the event happened. The browser's clock is trusted inside a sane window around ours — events
 * are batched for seconds, not days — and an unparseable or out-of-window time is replaced by now
 * rather than pinned to the window's edge: a tab whose clock is a day off has just sent the event,
 * so now is the better estimate of when it happened.
 */
export function eventTime(at: string, now: Date): Date {
  const t = Date.parse(at);
  if (Number.isNaN(t) || t < now.getTime() - PAST_MS || t > now.getTime() + FUTURE_MS) return now;
  return new Date(t);
}

/** A normalised route: the query string and fragment never reach the table; non-routes are dropped. */
export function cleanPath(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const path = v.split(/[?#]/, 1)[0] ?? "";
  return path.startsWith("/") && path.length <= MAX_PATH ? capped(path, MAX_PATH) : null;
}

export function cleanClientIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter(
      (id): id is string => typeof id === "string" && id.length > 0 && id.length <= MAX_CLIENT_ID,
    )
    .map((id) => capped(id, MAX_CLIENT_ID))
    .slice(0, MAX_CLIENT_IDS);
}

/** Visible milliseconds; browsers measure fractions, the column holds whole ones. */
export function cleanDuration(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const ms = Math.round(v);
  return ms >= 0 && ms <= MAX_DURATION_MS ? ms : null;
}

/**
 * The event's own small fields. Each key and value is judged alone and a bad one is dropped, never
 * the event: a tracker bug in one prop must not erase the page view it describes. Over-long strings
 * are cut to their cap rather than dropped, so a long error message still says what went wrong.
 */
export function cleanProps(v: unknown): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  if (typeof v !== "object" || v === null || Array.isArray(v)) return out;
  let kept = 0;
  for (const [key, value] of Object.entries(v)) {
    if (kept >= MAX_PROPS) break;
    if (!PROP_KEY.test(key)) continue;
    let clean: PropValue | undefined;
    if (value === null || typeof value === "boolean") clean = value;
    else if (typeof value === "number") clean = Number.isFinite(value) ? value : undefined;
    else if (typeof value === "string") {
      clean = capped(value, key === "stack" ? MAX_STACK : MAX_PROP_STRING);
    } else if (Array.isArray(value)) {
      clean = value
        .filter((item): item is string => typeof item === "string")
        .slice(0, MAX_PROP_ITEMS)
        .map((item) => capped(item, MAX_PROP_ITEM));
    }
    if (clean === undefined) continue;
    out[key] = clean;
    kept++;
  }
  return out;
}

function cleanEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const email = v.trim().toLowerCase();
  return email.length <= MAX_EMAIL && EMAIL.test(email) ? email : null;
}

/**
 * Validate one browser event (the contract's `WireEvent`), or null when it cannot be stored at
 * all: a bad name or session id, or an `at` that is not even a string. Every optional field that
 * fails its rule is dropped on its own. The ops' batch schema has already established that each
 * event is an object; everything inside it is still unchecked.
 */
export function cleanWireEvent(raw: Record<string, unknown>, now = new Date()): CleanEvent | null {
  const { name, at, sessionId } = raw;
  if (typeof name !== "string" || !NAME.test(name)) return null;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return null;
  if (typeof at !== "string") return null;
  return {
    name,
    occurredAt: eventTime(at, now),
    sessionId,
    path: cleanPath(raw.path),
    clientIds: cleanClientIds(raw.clientIds),
    durationMs: cleanDuration(raw.durationMs),
    ok: typeof raw.ok === "boolean" ? raw.ok : null,
    errorCode:
      typeof raw.errorCode === "string" && raw.errorCode
        ? capped(raw.errorCode, MAX_ERROR_CODE)
        : null,
    props: cleanProps(raw.props),
    viewAs: cleanEmail(raw.viewAs),
    surface: raw.surface === "portal" ? "portal" : "console",
  };
}

// ── Per-actor daily cap ────────────────────────────────────────────────────────────────────────

/** Client events one actor may store per UTC day; generous for a person, a wall for a loop. */
const DAILY_CAP = 5_000;

let capDay = "";
const usedToday = new Map<string, number>();

/**
 * Take one event from `actor`'s allowance for today. In memory on purpose: it guards the table
 * against a runaway tab, not a determined abuser, and a restart granting a fresh allowance is
 * harmless. The map is emptied when the UTC date rolls, so it never holds more than one day.
 */
function takeAllowance(actor: EventActor, now: Date): boolean {
  const day = now.toISOString().slice(0, 10);
  if (day !== capDay) {
    capDay = day;
    usedToday.clear();
  }
  const key = `${actor.kind}:${actor.id}`;
  const used = usedToday.get(key) ?? 0;
  if (used >= DAILY_CAP) return false;
  usedToday.set(key, used + 1);
  return true;
}

// ── Ingest ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Store a browser batch for `actor`, answering how many events were accepted.
 *
 * `channel` is the op it arrived through. On `portal` (a client's own tracker) the surface is fixed
 * and `viewAs` ignored, so a client cannot claim to be an admin's preview. On `console` (an admin's
 * tracker) each event names its surface — `portal` while previewing a client — and the login it
 * previewed. Invalid events and those past the daily cap are skipped silently.
 *
 * "Accepted" means validated and queued: the write itself is buffered (see the module comment), so
 * the count is what will be stored unless the database refuses the flush.
 */
export function acceptClientEvents(
  actor: EventActor,
  events: readonly Record<string, unknown>[],
  channel: "portal" | "console",
  now = new Date(),
): number {
  const rows: AppEventRow[] = [];
  for (const raw of events) {
    const e = cleanWireEvent(raw, now);
    if (!e) continue;
    if (!takeAllowance(actor, now)) break;
    const previewing = channel === "console" ? e.viewAs : null;
    rows.push({
      occurredAt: e.occurredAt,
      surface: channel === "console" ? e.surface : "portal",
      source: "client",
      name: e.name,
      actorKind: actor.kind,
      actorId: actor.id,
      actorEmail: actor.email.toLowerCase(),
      viewAsEmail: previewing,
      sessionId: e.sessionId,
      path: e.path,
      clientIds: e.clientIds,
      durationMs: e.durationMs,
      ok: e.ok,
      errorCode: e.errorCode,
      props: e.props,
    });
  }
  recordAppEvents(rows);
  return rows.length;
}

/** One op the API transport answered, timed. */
export interface ApiCall {
  surface: "portal" | "console";
  actorKind: "client" | "staff";
  actorId: string;
  actorEmail: string;
  /** For an admin's preview, the portal op it ran — not `viewPortalAs`. */
  op: string;
  viewAsEmail: string | null;
  durationMs: number;
  ok: boolean;
  errorCode: string | null;
}

/** Record one `api_call`. Never awaited by the transport and never throws into it. */
export function recordApiCall(call: ApiCall, now = new Date()): void {
  recordAppEvents([
    {
      occurredAt: now,
      surface: call.surface,
      source: "server",
      name: "api_call",
      actorKind: call.actorKind,
      actorId: call.actorId,
      actorEmail: call.actorEmail.toLowerCase(),
      viewAsEmail: call.viewAsEmail,
      // Op names reach here from the request, so an unknown one is bounded like any other string.
      op: capped(call.op, MAX_ERROR_CODE),
      durationMs: Math.min(Math.max(Math.round(call.durationMs), 0), 2_147_483_647),
      ok: call.ok,
      errorCode: call.errorCode,
    },
  ]);
}

// ── The buffered writer ────────────────────────────────────────────────────────────────────────

const FLUSH_AFTER_MS = 2_000;
/** Rows per insert, and the queue length that flushes early. 200 × 17 columns is far under the
 *  65,535 bind-parameter ceiling. */
const BATCH_ROWS = 200;
/** A database outage must not grow the queue without bound; the oldest events go first. */
const MAX_QUEUED = 10_000;

const queue: AppEventRow[] = [];
let timer: NodeJS.Timeout | null = null;
let inflight: Promise<void> | null = null;
let droppedSinceWarning = 0;
let prunedDay = "";

function scheduleFlush(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void flushAppEvents();
  }, FLUSH_AFTER_MS);
  // A pending analytics flush must never be what keeps a process (or a test run) alive.
  timer.unref?.();
}

/** Queue rows for the next flush. Synchronous and cheap: safe on any request path. */
export function recordAppEvents(rows: readonly AppEventRow[]): void {
  if (rows.length === 0) return;
  queue.push(...rows);
  if (queue.length > MAX_QUEUED) {
    const excess = queue.length - MAX_QUEUED;
    queue.splice(0, excess);
    droppedSinceWarning += excess;
  }
  if (queue.length >= BATCH_ROWS) void flushAppEvents();
  else scheduleFlush();
}

async function drain(): Promise<void> {
  if (droppedSinceWarning > 0) {
    console.error(`[app-events] queue full, dropped ${droppedSinceWarning} oldest event(s)`);
    droppedSinceWarning = 0;
  }
  while (queue.length > 0) {
    const batch = queue.splice(0, BATCH_ROWS);
    try {
      await db.insert(schema.appEvents).values(batch);
    } catch (e) {
      // The driver's cause, not the query error: that one quotes all ~3,400 bound values — every
      // email and prop in the batch — into the log.
      const cause = e instanceof Error && e.cause !== undefined ? e.cause : e;
      console.error(`[app-events] flush failed, dropped ${batch.length} event(s)`, cause);
    }
  }
  pruneOncePerDay();
}

/**
 * Write everything queued, one multi-row insert per `BATCH_ROWS`. Only one drain runs at a time —
 * a burst queues behind it instead of opening an insert per batch on a five-connection pool — and
 * rows that arrive as it finishes get a fresh timer, so nothing is stranded.
 */
export function flushAppEvents(): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  inflight ??= drain().finally(() => {
    inflight = null;
    if (queue.length > 0) scheduleFlush();
  });
  return inflight;
}

// ── Retention ──────────────────────────────────────────────────────────────────────────────────

const RETENTION_DAYS = 400;

/**
 * Delete events older than `RETENTION_DAYS`, answering how many went. A year and a month: enough to
 * compare any period with the same one last year, short enough that the table stays an index scan.
 */
export async function pruneAppEvents(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86_400_000);
  const deleted = await db.delete(schema.appEvents).where(lt(schema.appEvents.occurredAt, cutoff));
  return deleted.count;
}

/**
 * Prune on the first flush of each UTC day, in the background. Lazily, from the writer, because
 * the web process is the only one guaranteed to run this feature; a restart may prune twice in a
 * day, which deletes nothing the second time.
 */
function pruneOncePerDay(): void {
  const day = new Date().toISOString().slice(0, 10);
  if (day === prunedDay) return;
  prunedDay = day;
  pruneAppEvents()
    .then((n) => {
      if (n > 0) console.log(`[app-events] pruned ${n} event(s) older than ${RETENTION_DAYS} days`);
    })
    .catch((e) => console.error("[app-events] prune failed", e));
}
