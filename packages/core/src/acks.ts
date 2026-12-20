import type { ProviderId, ProviderRole } from "@tripup/contracts";
import type { Db } from "./db/open.ts";
import { CLASSIFY_PROMPT_SHAPE } from "./detect/corrections.ts";
import { FIX_PROMPT_SHAPE } from "./fixes/prompt.ts";

/**
 * Prompt acknowledgements (docs/ARCHITECTURE.md, Privacy): before the first prompt of a role leaves
 * this Mac for a scope, the user sees the exact prompt and which provider receives it. One row per
 * (role, scope, provider), bound to the prompt's shape: a different provider, or a prompt template
 * that changed what it sends, needs a new acknowledgement.
 */

/** What a role's prompts look like; an acknowledgement covers one shape. */
export const PROMPT_SHAPES: Record<ProviderRole, string> = { fix: FIX_PROMPT_SHAPE, detect: CLASSIFY_PROMPT_SHAPE };

export function isAcknowledged(db: Db, role: ProviderRole, scopeKey: string, provider: ProviderId): boolean {
  return db.prepare("SELECT 1 FROM prompt_acks WHERE role = ? AND scope_key = ? AND provider = ? AND shape = ?").get(role, scopeKey, provider, PROMPT_SHAPES[role]) !== undefined;
}

export function acknowledge(db: Db, role: ProviderRole, scopeKey: string, provider: ProviderId, now: string) {
  db.prepare(
    `INSERT INTO prompt_acks (role, scope_key, provider, acknowledged_at, shape) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (role, scope_key, provider) DO UPDATE SET acknowledged_at = excluded.acknowledged_at, shape = excluded.shape`,
  ).run(role, scopeKey, provider, now, PROMPT_SHAPES[role]);
}
