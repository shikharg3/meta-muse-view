import { createClientFromRequest } from "npm:@base44/sdk";
import { secrets } from "base44:runtime";

/**
 * Sends the portal's scheduled reports. Run every hour by the app's "Send scheduled reports"
 * workflow; an admin may also run it by hand to send whatever is due right now. A schedule's owner
 * sends one at once with `{ action: "sendNow", scheduleId }` — the Reports page's Send now.
 *
 * The VPS decides everything — which schedules are due, what each report holds, whose schedule it
 * is — and hands back finished emails, each with its report as an Excel file
 * (`POST /api/v1/report-schedules/claim`, or `…/send-now` for one schedule; see
 * `src/server/fns/portal-report-schedules.ts`). This function stores each file with `UploadFile`,
 * puts the file's address into its email, delivers it — only Base44 can send mail — then reports
 * what happened (`…/settle`). It builds no figure and chooses no recipient.
 *
 * The stored file is public: anyone holding its address can download it. That is the point — the
 * recipients are any addresses the owner typed, most without a portal login.
 *
 * Holds the STAFF token (`VPS_API_TOKEN`, the same secret as `staff`): the claim acts on every
 * client's schedules, which no portal login's token may. The VPS accepts these routes without an
 * actor, because a workflow run has no signed-in user to name, and a client is not a staff user.
 *
 * Who may call it: for the sweep, the workflow (no user) or a Base44 admin — a signed-in client is
 * refused, because a portal page has no reason to. For Send now, any signed-in user: the VPS sends
 * a schedule only for the address that owns it, which is the address Base44 signed in here.
 */

const APP_NAME = "DOT Analytics";
/** Where every link in the email points — the published portal. */
const PORTAL_URL = "https://analytics.dotaudiences.com";
/** Where the Excel file's address goes in an email — `REPORT_FILE_URL` in `portal-report-email.ts`. */
const REPORT_FILE_URL = "{{report_file_url}}";
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

interface ScheduledEmail {
  scheduleId: string;
  to: string[];
  subject: string;
  html: string;
  /** The whole report as .xlsx; null when the report has no rows. */
  file: { name: string; base64: string } | null;
}

interface Delivery {
  scheduleId: string;
  sent: string[];
  failed: { email: string; error: string }[];
}

/** The two Core integrations this function calls, on the service role. */
interface Core {
  UploadFile(input: { file: File }): Promise<{ file_url?: unknown }>;
  SendEmail(input: {
    to: string;
    subject: string;
    body: string;
    from_name: string;
  }): Promise<unknown>;
}

const fail = (status: number, code: string, message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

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

/**
 * Store the email's Excel file and send the email to each recipient. A file that cannot be stored
 * fails the whole email: without it the email's one button leads nowhere.
 */
async function deliver(core: Core, email: ScheduledEmail): Promise<Delivery> {
  const delivery: Delivery = { scheduleId: email.scheduleId, sent: [], failed: [] };
  let html = email.html;
  if (email.file) {
    try {
      const bytes = Uint8Array.from(atob(email.file.base64), (c) => c.charCodeAt(0));
      const { file_url: url } = await core.UploadFile({
        file: new File([bytes], email.file.name, { type: XLSX_TYPE }),
      });
      if (typeof url !== "string" || !url.startsWith("https://")) {
        throw new Error("storage returned no address");
      }
      // The placeholder sits inside an href.
      html = html.replaceAll(REPORT_FILE_URL, url.replace(/&/g, "&amp;").replace(/"/g, "&quot;"));
    } catch (e) {
      const message = messageOf(e);
      console.error(`[report-schedules] ${email.scheduleId} file not stored:`, message);
      delivery.failed = email.to.map((to) => ({
        email: to,
        error: `The Excel file could not be stored: ${message}`.slice(0, 500),
      }));
      return delivery;
    }
  }
  for (const to of email.to) {
    try {
      await core.SendEmail({
        to,
        subject: email.subject,
        body: html,
        from_name: APP_NAME,
      });
      delivery.sent.push(to);
    } catch (e) {
      const message = messageOf(e);
      console.error(`[report-schedules] ${email.scheduleId} to ${to} failed:`, message);
      delivery.failed.push({ email: to, error: message.slice(0, 500) });
    }
  }
  return delivery;
}

/** Report what was delivered. The mail went either way; only the record of it may not. */
async function settle(base: string, token: string, results: Delivery[]): Promise<void> {
  if (results.length === 0) return;
  try {
    await vps(base, token, "report-schedules/settle", { results });
  } catch (e) {
    console.error("[report-schedules] settle failed:", messageOf(e));
  }
}

export default async function (req: Request): Promise<Response> {
  const base = secrets.get("VPS_API_URL");
  const token = secrets.get("VPS_API_TOKEN");
  if (!base || !token) return fail(503, "misconfigured", "VPS_API_URL / VPS_API_TOKEN unset.");

  const client = createClientFromRequest(req);
  const core: Core = client.asServiceRole.integrations.Core;
  // `auth.me()` throws when there is no user — which is exactly the workflow's case.
  let user: { email?: string | null; role?: string | null } | null = null;
  try {
    user = await client.auth.me();
  } catch {
    user = null;
  }
  // The workflow posts no body: anything that is not a Send now is the sweep.
  const body = (await req.json().catch(() => null)) as {
    action?: unknown;
    scheduleId?: unknown;
  } | null;

  if (body?.action === "sendNow") {
    if (!user?.email) return fail(401, "unauthorized", "Sign in first.");
    const scheduleId = typeof body.scheduleId === "string" ? body.scheduleId : "";
    if (!scheduleId) return fail(400, "bad_request", "Send the scheduleId to send.");

    let out: ScheduledEmail | { error: string };
    try {
      out = await vps<ScheduledEmail | { error: string }>(
        base,
        token,
        "report-schedules/send-now",
        {
          portalUrl: PORTAL_URL,
          scheduleId,
          email: user.email,
        },
      );
    } catch (e) {
      const message = messageOf(e);
      console.error("[report-schedules] send-now failed:", message);
      return fail(502, "send_now_failed", message);
    }
    if ("error" in out) return fail(409, "refused", out.error);

    const delivery = await deliver(core, out);
    await settle(base, token, [delivery]);
    console.log(
      `[report-schedules] ${out.scheduleId} sent now: ${delivery.sent.length} sent, ${delivery.failed.length} failed`,
    );
    return Response.json({
      ok: true,
      sent: delivery.sent.length,
      failed: delivery.failed.length,
    });
  }

  if (user?.email && user.role !== "admin") return fail(403, "forbidden", "Admin access required.");

  let emails: ScheduledEmail[];
  try {
    ({ emails } = await vps<{ emails: ScheduledEmail[] }>(base, token, "report-schedules/claim", {
      portalUrl: PORTAL_URL,
    }));
  } catch (e) {
    const message = messageOf(e);
    console.error("[report-schedules] claim failed:", message);
    return fail(502, "claim_failed", message);
  }

  const results: Delivery[] = [];
  for (const email of emails) results.push(await deliver(core, email));
  await settle(base, token, results);

  const sent = results.reduce((n, r) => n + r.sent.length, 0);
  const failed = results.reduce((n, r) => n + r.failed.length, 0);
  console.log(`[report-schedules] ${results.length} schedule(s), ${sent} sent, ${failed} failed`);
  return Response.json({ ok: true, schedules: results.length, sent, failed });
}
