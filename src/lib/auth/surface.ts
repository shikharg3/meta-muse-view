import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which app a STAFF request came through, when it says.
 *
 * Two Base44 apps hold the staff token: MetaConsole's internal one and DOT Analytics, whose admin
 * console reaches the VPS through its `staff`, `staff-stream` and `app-users` functions. Those
 * functions mark every request `X-Surface: analytics` themselves — the browser cannot set or drop
 * it — and the VPS applies the analytics console's own rules (super-admin restrictions, its op
 * allowlist) only there. MetaConsole sends no header and is unaffected.
 */
export type Surface = "analytics";

const storage = new AsyncLocalStorage<Surface>();

export function runOnSurface<T>(surface: Surface | null, fn: () => Promise<T>): Promise<T> {
  return surface ? storage.run(surface, fn) : fn();
}

export const currentSurface = (): Surface | null => storage.getStore() ?? null;

/** The surface a request names, or null when it names none (or one this server does not know). */
export const surfaceOf = (request: Request): Surface | null =>
  request.headers.get("x-surface")?.trim().toLowerCase() === "analytics" ? "analytics" : null;
