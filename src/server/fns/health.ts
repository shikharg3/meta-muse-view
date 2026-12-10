import { sql } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { connectionHealth, type ConnectionHealth } from "@/lib/meta-connections";
import { getServiceHealth, type ServiceHealth } from "@/sync/state";

export interface MetaHealth {
  /** One entry per Meta connection (Business Manager): its token verdict, tier and last pass. A dead
   *  connection stops only its own accounts, so health is per connection, never one global token. */
  connections: ConnectionHealth[];
  notion: ServiceHealth | null; // "notion": reads the client/account mapping off the board
  /** "notion-budget": writes the 🤖 columns back. Fails independently of the read above — a renamed
   *  column stopped it for six days in Aug 2026 while `notion` stayed green — so the badge needs
   *  both. Null = never run. */
  notionBudget: ServiceHealth | null;
  /** "sync-cycle": the pass itself. Lets the badge tell a 4-5h full pass apart from a dead worker —
   *  the token check and the `notion` read are both stamped at the top of a cycle. */
  syncCycle: ServiceHealth | null;
  lastRefreshAt: string | null; // max lastInsightsSync — the last successful data refresh (ISO)
}

/** Lightweight Meta connection health for the always-visible sidebar status badge.
 *  Reachable by any approved user (the auth gate blocks unapproved/anon before this runs). */
export async function fetchMetaHealth(): Promise<MetaHealth> {
  const [connections, notion, notionBudget, syncCycle, [sync]] = await Promise.all([
    connectionHealth(),
    getServiceHealth("notion"),
    getServiceHealth("notion-budget"),
    getServiceHealth("sync-cycle"),
    db
      .select({ last: sql<string | null>`max(${schema.syncState.lastInsightsSync})` })
      .from(schema.syncState),
  ]);
  const syncDate = sync?.last ? new Date(sync.last) : null;
  const lastRefreshAt =
    syncDate && !Number.isNaN(syncDate.getTime()) ? syncDate.toISOString() : null;
  return { connections, notion, notionBudget, syncCycle, lastRefreshAt };
}
