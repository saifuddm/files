import type { ProviderId, ProviderRole } from "@tripup/contracts";
import type { Db } from "./db/open.ts";

/**
 * Prompt acknowledgements (docs/ARCHITECTURE.md, Privacy): before the first prompt of a role leaves
 * this Mac for a scope, the user sees the exact prompt and which provider receives it. One row per
 * (role, scope, provider); a different provider needs its own acknowledgement.
 */

export function isAcknowledged(db: Db, role: ProviderRole, scopeKey: string, provider: ProviderId): boolean {
  return db.prepare("SELECT 1 FROM prompt_acks WHERE role = ? AND scope_key = ? AND provider = ?").get(role, scopeKey, provider) !== undefined;
}

export function acknowledge(db: Db, role: ProviderRole, scopeKey: string, provider: ProviderId, now: string) {
  db.prepare("INSERT INTO prompt_acks (role, scope_key, provider, acknowledged_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").run(role, scopeKey, provider, now);
}
