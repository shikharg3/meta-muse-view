import { createClientFromRequest } from "npm:@base44/sdk";
import { secrets } from "base44:runtime";

/**
 * The app's sign-in accounts and their Base44 role, for the admin console's Users page.
 *
 * Two things the console needs that live in Base44, not on the VPS:
 *
 * - **Who has an account.** Someone who signs up on their own gets a Base44 account and nothing
 *   else — no `portal_users` row, so the console never saw them. Listed here, an account with no
 *   portal login shows as "Pending: waiting for access".
 * - **Their role.** `admin` is what lets the `staff` function through, so it is half of what opens
 *   the console. The other half is an approved admin or superadmin row on the VPS
 *   (`requireAdmin`), and that row is also what makes an admin a SUPER admin. The console shows
 *   three roles — Super admin, Admin, Member — but `setRole` gives only Admin or Member: super
 *   admins are made in MetaConsole, never here.
 *
 * Super admins are hidden from admins who are not one: `list` leaves their accounts out for such a
 * caller (`listPortalUsers` on the VPS does the same for their portal logins).
 *
 * Reading accounts takes the service role (Base44 lists users only from backend functions), so the
 * caller is gated twice, exactly like `staff`: the Base44 `admin` role here, then the VPS decides —
 * every action first calls a staff op AS the caller (`X-Actor-Email`), and nothing is read or
 * changed unless that call succeeds.
 *
 *   list    → `listUsers` (requireAdmin; also gives each address's staff role/status, the
 *             caller's included), then the Base44 accounts, less super admins' for a caller who
 *             is not one.
 *   setRole → `setConsoleRole` (requireAdmin, the role rules — a super admin only by a super admin —
 *             and the audit entry), then the Base44 role: `admin` for a super admin or admin,
 *             `user` for a member. In that order, so a refusal changes nothing, and a Base44 failure
 *             after the VPS agreed leaves the console still closed to them (both halves are needed).
 *
 * Every VPS call carries `X-Surface: analytics`, like `staff`'s.
 */

/** Base44's own two roles. */
type AppRole = "admin" | "user";
/** The console's roles that `setRole` may give. Super admin is MetaConsole's to give. */
type ConsoleRole = "admin" | "member";
const CONSOLE_ROLES: readonly ConsoleRole[] = ["admin", "member"];

interface Account {
  id: string;
  email: string;
  name: string | null;
  role: AppRole;
  createdAt: string | null;
  /** Has confirmed the address (Base44's emailed code). */
  verified: boolean;
  disabled: boolean;
  /** Their row on the VPS, when the address has ever called it: what MetaConsole calls them. */
  console: { role: string; status: string } | null;
}

interface BaseUser {
  id: string;
  email?: string | null;
  full_name?: string | null;
  role?: string | null;
  created_date?: string | null;
  is_verified?: boolean | null;
  disabled?: boolean | null;
  is_service?: boolean | null;
}

type Envelope =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string } };

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const PAGE = 500;

const fail = (status: number, code: string, message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });

/** A staff op as the signed-in admin. The VPS answers in the same envelope the console reads. */
async function vps(base: string, token: string, actor: string, op: string, data: unknown) {
  const res = await fetch(`${base.replace(/\/+$/, "")}/api/v1/invoke`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-actor-email": actor,
      "x-surface": "analytics",
    },
    body: JSON.stringify({ op, data }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => null)) as Envelope | null;
  return { status: res.status, body };
}

/** Pass a VPS refusal through unchanged, so the console's "not an admin" screens still work. */
const relay = (status: number, body: Envelope | null) =>
  body && body.ok === false
    ? Response.json(body, { status: status >= 400 ? status : 502 })
    : fail(502, "upstream", "The analytics service did not answer.");

/** The one call `allAccounts` makes on the service-role User entity. */
interface UserEntity {
  list(sort: string, limit: number, skip: number): Promise<unknown>;
}

async function allAccounts(users: UserEntity): Promise<BaseUser[]> {
  const out: BaseUser[] = [];
  for (let skip = 0; ; skip += PAGE) {
    const page = (await users.list("created_date", PAGE, skip)) as BaseUser[];
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

const lower = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

export default async function (req: Request): Promise<Response> {
  if (req.method !== "POST") return fail(405, "method_not_allowed", "POST only.");
  const base = secrets.get("VPS_API_URL");
  const token = secrets.get("VPS_API_TOKEN");
  if (!base || !token) return fail(503, "misconfigured", "VPS_API_URL / VPS_API_TOKEN unset.");

  const client = createClientFromRequest(req);
  // `auth.me()` throws rather than returning null — see the note in portal/entry.ts.
  let me: { email?: string | null; role?: string | null } | null = null;
  try {
    me = await client.auth.me();
  } catch (e) {
    return fail(
      401,
      "unauthorized",
      `Not signed in — ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!me?.email) return fail(401, "unauthorized", "Sign in first.");
  // Fail closed on an absent role: a missing field must never read as "admin".
  if (me.role !== "admin") return fail(403, "forbidden", "Admin access required.");
  const actor = lower(me.email);

  let body: { action?: unknown; email?: unknown; role?: unknown };
  try {
    body = await req.json();
  } catch {
    return fail(400, "bad_request", "Body must be JSON.");
  }

  if (body.action === "list") {
    const staff = await vps(base, token, actor, "listUsers", {});
    if (!staff.body || staff.body.ok !== true) return relay(staff.status, staff.body);
    const result = staff.body.data as {
      users?: { email: string; role: string; status: string }[];
      error?: string;
    };
    if (!result?.users) return fail(403, "forbidden", result?.error ?? "Admin access required.");
    const consoleByEmail = new Map(
      result.users.map((u) => [lower(u.email), { role: u.role, status: u.status }]),
    );
    // Super admins see each other; an admin who is not one never receives their accounts.
    const seesSupers = consoleByEmail.get(actor)?.role === "superadmin";

    const accounts: Account[] = (await allAccounts(client.asServiceRole.entities.User))
      .filter((u) => !u.is_service && u.email)
      .map(
        (u): Account => ({
          id: u.id,
          email: lower(u.email),
          name: u.full_name?.trim() || null,
          role: u.role === "admin" ? "admin" : "user",
          createdAt: u.created_date ?? null,
          verified: u.is_verified !== false,
          disabled: u.disabled === true,
          console: consoleByEmail.get(lower(u.email)) ?? null,
        }),
      )
      .filter((a) => seesSupers || a.console?.role !== "superadmin");
    return Response.json({ ok: true, data: accounts });
  }

  if (body.action === "setRole") {
    const email = typeof body.email === "string" ? lower(body.email) : "";
    const role = CONSOLE_ROLES.find((r) => r === body.role) ?? null;
    if (!EMAIL.test(email) || !role)
      return fail(400, "bad_request", "Send an email and a role of admin or member.");
    if (email === actor) return fail(409, "own_role", "You can't change your own role.");

    // Before anything changes: there must be an account to give the role to.
    const account = (await allAccounts(client.asServiceRole.entities.User)).find(
      (u) => !u.is_service && lower(u.email) === email,
    );
    if (!account)
      return fail(404, "no_account", "They need to sign up before they can be given a role.");

    const verdict = await vps(base, token, actor, "setConsoleRole", { email, role });
    if (!verdict.body || verdict.body.ok !== true) return relay(verdict.status, verdict.body);
    const outcome = verdict.body.data as { ok?: boolean; error?: string } | null;
    if (!outcome?.ok) return fail(409, "refused", outcome?.error ?? "The role change was refused.");

    const appRole: AppRole = role === "member" ? "user" : "admin";
    try {
      if (account.role !== appRole)
        await client.asServiceRole.entities.User.update(account.id, { role: appRole });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(`[app-users] role ${role} for ${email} failed after the VPS agreed:`, message);
      return fail(502, "role_not_saved", `The role could not be saved (${message}). Try again.`);
    }
    console.log(`[app-users] ${actor} set ${email} to ${role}`);
    return Response.json({ ok: true, data: { email, role } });
  }

  return fail(400, "bad_request", 'action must be "list" or "setRole".');
}
