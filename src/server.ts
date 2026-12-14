import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { handleAuth } from "./lib/auth/gate";
import { env as appEnv } from "./lib/env";
import { isImportHost } from "./lib/import-host";
import { handleChatStream } from "./server/agent/stream";
import { handleApiRequest } from "./server/api/http";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

/** Pages served only on IMPORT_HOSTS. Keep in step with the map in deploy/159.65.110.111.conf. */
const IP_ONLY_PATHS = ["/import", "/scheduled-reports"];

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!body.includes('"unhandled":true') || !body.includes('"message":"HTTPError"')) {
    return response;
  }

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const url = new URL(request.url);
      // The CSV import and the ad-set reports exist only on IMPORT_HOSTS (the droplet's bare IP).
      // Everywhere else they are a plain 404, before auth, so a domain does not even show that the
      // pages exist. Their server fns re-check the host themselves: client-side navigation never
      // requests these paths.
      if (
        IP_ONLY_PATHS.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`)) &&
        !isImportHost(url.host, appEnv().IMPORT_HOSTS)
      ) {
        return new Response("Not found", { status: 404 });
      }

      // The HTTP API for the Base44 frontend, ahead of the cookie gate on purpose: the gate 302s
      // HTML callers to /login and 401s everything else, neither of which is a sane answer for a
      // bearer-token machine caller. It authenticates itself and returns null for other paths.
      const apiResponse = await handleApiRequest(request);
      if (apiResponse) return apiResponse;

      // Auth gate: handles /auth/* and blocks unauthenticated access to everything
      // except the login/signup pages and static assets.
      const authResponse = await handleAuth(request);
      if (authResponse) return authResponse;

      // Served here rather than as a server fn: server fns serialise one whole return value, and
      // this endpoint's entire purpose is to emit events while the turn is still running.
      if (url.pathname === "/api/chat/stream") {
        return await handleChatStream(request);
      }

      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response);
    } catch (error) {
      console.error(error);
      return new Response(renderErrorPage(), {
        status: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  },
};
