import { base44 } from "@/api/base44Client";

/**
 * The agency-side client, used ONLY by the `/admin` routes.
 *
 * Kept separate from `src/api/portal.js` on purpose. The two talk to the same API with different
 * authority, and a single `call(op)` helper would make the authority a property of the op name
 * rather than of the import — so a portal page could reach an agency op by typo. Two modules means
 * `git grep callStaff src/pages src/components` is a complete audit of the privileged surface, and
 * anything outside `admin/` showing up there is a bug you can see.
 */

/**
 * Thrown for transport and authorisation failures. `status` is the HTTP status the answer came with
 * (0 when none did).
 */
export class StaffError extends Error {
  constructor(op, info, status = 0) {
    super(info.message);
    this.name = "StaffError";
    this.op = op;
    this.info = info;
    this.status = status;
  }
}

function readError(raw, op, status) {
  if (
    raw &&
    typeof raw === "object" &&
    typeof raw.code === "string" &&
    typeof raw.message === "string"
  ) {
    return raw;
  }
  return { code: "unreachable", message: `"${op}" failed (${status}).` };
}

/**
 * Tell the product analytics about a call that failed in transit — no answer, an answer that is
 * not the envelope, or a 5xx — never about a refusal the UI handles. Imported lazily because the
 * tracker sends the console's events through `callStaff`.
 */
function reportFailure(op, code, status) {
  import("@/lib/analytics").then(
    (analytics) => analytics.trackApiFailure(op, code, status),
    () => {},
  );
}

/**
 * POST to one of the staff-side functions and unwrap its envelope, reporting transport failures.
 * `op` names the call in errors and in analytics.
 */
async function post(path, op, payload, keepalive) {
  let res;
  try {
    res = await base44.functions.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      keepalive,
    });
  } catch (e) {
    reportFailure(op, e?.name === "TimeoutError" ? "timeout" : "network", 0);
    throw e;
  }

  const body = await res.json().catch(() => null);
  const enveloped = body && typeof body === "object" && "ok" in body;
  if (enveloped && body.ok === true) return body.data;
  const info = readError(enveloped ? body.error : null, op, res.status);
  if (!enveloped || res.status >= 500) reportFailure(op, info.code, res.status);
  throw new StaffError(op, info, res.status);
}

/**
 * Call an agency op. Resolves to the op's `data`, or throws `StaffError`. `keepalive` lets the
 * request outlive the page — the analytics tracker's last batch as a tab closes or reloads.
 *
 * Several ops answer `ok: true` with a domain failure INSIDE the payload
 * (`{ ok: false, error }` from the mutations, `{ error }` from finance). That is their existing
 * contract and the admin UI branches on it, so it is returned untouched rather than normalised
 * into a throw — only transport and authorisation problems throw here.
 */
export function callStaff(op, data, { keepalive = false } = {}) {
  return post("/staff", op, { op, data }, keepalive);
}

/**
 * The app's sign-in accounts and their admin/user role (`app-users` backend function): `list`, or
 * `setRole` with `{ email, role }`. Same envelope and errors as `callStaff` — the function asks the
 * VPS as the caller first, so "not an admin" and "not approved yet" arrive exactly as they do there.
 */
export function callAppUsers(action, data = {}) {
  return post("/app-users", `app-users/${action}`, { action, ...data }, false);
}

/** True when the signed-in account is not an agency admin — the UI shows "not authorised". */
export function isNotAdmin(err) {
  return err instanceof StaffError && err.info.code === "forbidden";
}

/**
 * True when the agency API knows this address but has not approved it. The VPS creates a pending
 * staff row the first time a new address calls it, so this is what a brand-new admin sees.
 */
export function isNotApproved(err) {
  return err instanceof StaffError && err.info.code === "not_approved";
}
