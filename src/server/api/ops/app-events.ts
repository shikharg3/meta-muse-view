import { z } from "zod";
import { currentPortalActor } from "@/portal/context";
import { acceptClientEvents, CONSOLE_TRACK_OP, PORTAL_TRACK_OP } from "@/server/fns/app-events";
import { requireAdmin } from "@/server/fns/auth";
import { defineOp, staffName } from "../registry";

/**
 * The browser tracker's two doors into `app_events` (`src/server/fns/app-events.ts`).
 *
 * The batch is validated here only as "1–50 objects"; each event is then judged field by field by
 * the writer, which skips a bad event instead of failing the batch — one malformed event from an
 * old tab must not cost the other forty-nine. `mode: "write"` because each call stores rows.
 */
const batch = z.object({ events: z.array(z.record(z.string(), z.unknown())).min(1).max(50) });

/**
 * A client's own events, on the PORTAL token. The actor is the calling portal login, never
 * anything in the body.
 *
 * Never reached through the admin preview: `runPortalOpAs` answers `{ accepted: 0 }` for it before
 * it runs, because there the portal context holds the CLIENT the admin is looking at and storing
 * would put the admin's clicks on the client's record. The preview sends its events through
 * `trackConsoleEvents` instead, as the admin.
 */
export const portalTrack = defineOp({
  name: PORTAL_TRACK_OP,
  mode: "write",
  input: batch,
  handler: async ({ events }) => {
    const actor = currentPortalActor();
    return {
      accepted: acceptClientEvents(
        { kind: "client", id: actor.id, email: actor.email },
        events,
        "portal",
      ),
    };
  },
});

/**
 * An admin's events from the DOT Analytics admin console — and from the portal while they preview
 * a client, which each event marks with `surface: "portal"` and the previewed login in `viewAs`.
 * Any approved admin, since every admin's own usage is recorded; reading it back is super-admin
 * only.
 */
export const trackConsoleEvents = defineOp({
  name: staffName(CONSOLE_TRACK_OP),
  mode: "write",
  input: batch,
  handler: async ({ events }) => {
    const me = await requireAdmin();
    return {
      accepted: acceptClientEvents(
        { kind: "staff", id: me.id, email: me.email },
        events,
        "console",
      ),
    };
  },
});
