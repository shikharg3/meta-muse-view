import { createClientFromRequest } from "npm:@base44/sdk";
import { secrets } from "base44:runtime";

/**
 * Sends the portal's scheduled reports. Run every hour by the app's "Send scheduled reports"
 * workflow; an admin may also run it by hand to send whatever is due right now.
 *
 * The VPS decides everything — which schedules are due, what each report holds, who may receive it
 * — and hands back finished emails (`POST /api/v1/report-schedules/claim`, see
 * `src/server/fns/portal-report-schedules.ts`). This function only delivers them, because only
 * Base44 can send mail, then reports what happened (`…/settle`). It builds no figure and chooses no
 * recipient, so a caller can make it send nothing that was not already due.
 *
 * Holds the STAFF token (`VPS_API_TOKEN`, the same secret as `staff`): the claim acts on every
 * client's schedules, which no portal login's token may. The VPS accepts these two routes without
 * an actor, because a workflow run has no signed-in user to name.
 *
 * Who may call it: the workflow (no user) or a Base44 admin. A signed-in client is refused — not
 * because it could leak anything, but because a portal page has no reason to.
 */

const APP_NAME = "DOT Analytics";
/** Where every link in the email points — the published portal. */
const PORTAL_URL = "https://analytics.dotaudiences.com";

interface ScheduledEmail {
  scheduleId: string;
  to: string[];
  subject: string;
  html: string;
}

interface Delivery {
  scheduleId: string;
  sent: string[];
  failed: { email: string; error: string }[];
}

const fail = (status: number, code: string, message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });

async function vps<T>(base: string, token: string, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${base.replace(/\/+$/, "")}/api/v1/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4 * 60 * 1000),
  });
  const envelope = await res.json().catch(() => null);
  if (!envelope || envelope.ok !== true) {
    const message = envelope?.error?.message ?? `HTTP ${res.status}`;
    throw new Error(`${path}: ${message}`);
  }
  return envelope.data as T;
}

export default async function (req: Request): Promise<Response> {
  const base = secrets.get("VPS_API_URL");
  const token = secrets.get("VPS_API_TOKEN");
  if (!base || !token) return fail(503, "misconfigured", "VPS_API_URL / VPS_API_TOKEN unset.");

  const client = createClientFromRequest(req);
  // `auth.me()` throws when there is no user — which is exactly the workflow's case.
  let user: { email?: string | null; role?: string | null } | null = null;
  try {
    user = await client.auth.me();
  } catch {
    user = null;
  }
  if (user?.email && user.role !== "admin") return fail(403, "forbidden", "Admin access required.");

  let emails: ScheduledEmail[];
  try {
    ({ emails } = await vps<{ emails: ScheduledEmail[] }>(base, token, "report-schedules/claim", {
      portalUrl: PORTAL_URL,
    }));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[report-schedules] claim failed:", message);
    return fail(502, "claim_failed", message);
  }

  const results: Delivery[] = [];
  for (const email of emails) {
    const delivery: Delivery = { scheduleId: email.scheduleId, sent: [], failed: [] };
    for (const to of email.to) {
      try {
        await client.asServiceRole.integrations.Core.SendEmail({
          to,
          subject: email.subject,
          body: email.html,
          from_name: APP_NAME,
        });
        delivery.sent.push(to);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[report-schedules] ${email.scheduleId} to ${to} failed:`, message);
        delivery.failed.push({ email: to, error: message.slice(0, 500) });
      }
    }
    results.push(delivery);
  }

  if (results.length > 0) {
    try {
      await vps(base, token, "report-schedules/settle", { results });
    } catch (e) {
      // The mail went; only the record of it did not. Say so, but do not report the run as failed.
      console.error(
        "[report-schedules] settle failed:",
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  const sent = results.reduce((n, r) => n + r.sent.length, 0);
  const failed = results.reduce((n, r) => n + r.failed.length, 0);
  console.log(`[report-schedules] ${results.length} schedule(s), ${sent} sent, ${failed} failed`);
  return Response.json({ ok: true, schedules: results.length, sent, failed });
}
