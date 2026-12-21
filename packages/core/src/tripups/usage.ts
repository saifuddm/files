import type { Agent, DocumentUsage, Scope } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { scopeFilter } from "./query.ts";
import { VERSION_SEEN_SQL } from "./versions.ts";

/**
 * A read that read something: its result does not say the file is missing or failed. Skills and docs,
 * Files (detect/detectors.ts, file touches), and follow-up count only these as reads, so the same
 * file has the same reads everywhere. SQL expression over `e` (events).
 */
export const READ_SUCCEEDED_SQL = "(e.result_evidence IS NULL OR e.result_evidence NOT IN ('missing', 'error'))";

/**
 * Skills and docs (docs/ARCHITECTURE.md, UI): touches per document and agent, and reads per
 * section of the current version. The share of touches per agent is the agent skew column.
 * Read-only documents (plugins, synced) are listed only when something touched them. Reads are
 * direct reads of the document that succeeded (not reads of other files in its skill, nor reads of
 * a missing file or that failed), by any session. The section heatmap is of
 * the version on disk now, so it counts the exact reads of that version, plus exact reads of an
 * unknown version (before Tripup first observed the file) when no change has been observed since;
 * `readMapping` accounts for every read the sections leave out.
 */
export function documentUsage(db: Db, scope: Scope | null): DocumentUsage[] {
  const filter = scopeFilter(scope, "d.project_id");
  const docs = db
    .prepare(
      `SELECT d.id, d.scope, d.project_id, d.path, d.rel_path, d.kind, d.skill_name, d.read_only, d.current_hash
       FROM documents d WHERE d.gone_at IS NULL AND d.kind != 'repo_file' AND ${filter.sql} ORDER BY d.rel_path`,
    )
    .all(...filter.params) as Array<{
    id: number;
    scope: "global" | "project";
    project_id: number | null;
    path: string;
    rel_path: string;
    kind: "instructions" | "skill_file";
    skill_name: string | null;
    read_only: number;
    current_hash: string | null;
  }>;
  const touches = db
    .prepare(
      `SELECT t.document_id, s.agent, count(*) AS touches, sum(e.kind = 'read' AND t.direct = 1 AND ${READ_SUCCEEDED_SQL}) AS reads, min(e.ts) AS first, max(e.ts) AS last
       FROM document_touches t JOIN events e ON e.id = t.event_id JOIN sessions s ON s.id = t.session_id GROUP BY t.document_id, s.agent`,
    )
    .all() as Array<{ document_id: number; agent: Agent; touches: number; reads: number; first: string; last: string }>;
  const sessions = new Map(
    (db.prepare("SELECT document_id, count(DISTINCT session_id) AS n FROM document_touches GROUP BY document_id").all() as Array<{ document_id: number; n: number }>).map(
      (row) => [row.document_id, row.n],
    ),
  );
  const byDoc = new Map<number, typeof touches>();
  for (const row of touches) byDoc.set(row.document_id, [...(byDoc.get(row.document_id) ?? []), row]);
  const sectionsOf = db.prepare(
    `SELECT s.idx, s.level, s.title, s.start_line, s.end_line FROM sections s JOIN document_versions v ON v.id = s.version_id
     WHERE v.document_id = ? AND v.hash = ? ORDER BY s.idx`,
  );
  // version: 'current' (read the version on disk now), 'assumed' (unknown version, and every
  // observation of the file is its current content), or 'changed'.
  const readsOf = db.prepare(
    `SELECT r.start_line, r.end_line, r.whole, r.exact,
       CASE WHEN r.seen = r.current_hash THEN 'current'
            WHEN r.seen IS NULL AND NOT EXISTS (SELECT 1 FROM document_observations o WHERE o.document_id = r.document_id AND o.hash IS NOT r.current_hash)
              THEN 'assumed'
            ELSE 'changed' END AS version
     FROM (SELECT e.start_line, e.end_line, json_extract(e.data, '$.whole') AS whole, coalesce(json_extract(e.data, '$.exact'), 0) AS exact,
             ${VERSION_SEEN_SQL} AS seen, d.current_hash, d.id AS document_id
           FROM document_touches t JOIN events e ON e.id = t.event_id JOIN documents d ON d.id = t.document_id
           WHERE t.document_id = ? AND t.direct = 1 AND e.kind = 'read' AND ${READ_SUCCEEDED_SQL}) r`,
  );

  const out: DocumentUsage[] = [];
  for (const doc of docs) {
    const rows = byDoc.get(doc.id) ?? [];
    if (doc.read_only === 1 && rows.length === 0) continue;
    const allReads =
      rows.length > 0
        ? (readsOf.all(doc.id) as Array<{ start_line: number | null; end_line: number | null; whole: number; exact: number; version: "current" | "assumed" | "changed" }>)
        : [];
    const versioned = allReads.filter((r) => r.version !== "changed");
    const reads = versioned.filter((r) => r.exact);
    const sections = doc.current_hash
      ? (sectionsOf.all(doc.id, doc.current_hash) as Array<{ idx: number; level: number; title: string; start_line: number; end_line: number }>)
      : [];
    out.push({
      document: {
        id: doc.id,
        path: doc.path,
        relPath: doc.rel_path,
        skillName: doc.skill_name,
        readOnly: doc.read_only === 1,
        scope: doc.scope === "global" ? { kind: "global" } : { kind: "project", projectId: doc.project_id! },
        kind: doc.kind,
      },
      touches: rows.reduce((sum, row) => sum + row.touches, 0),
      reads: rows.reduce((sum, row) => sum + row.reads, 0),
      sessions: sessions.get(doc.id) ?? 0,
      firstTouched: rows.reduce<string | null>((first, row) => (first === null || row.first < first ? row.first : first), null),
      lastTouched: rows.reduce<string | null>((last, row) => (last === null || row.last > last ? row.last : last), null),
      byAgent: Object.fromEntries(rows.map((row) => [row.agent, row.touches])),
      sections: sections.map((section) => ({
        idx: section.idx,
        level: section.level,
        title: section.title,
        startLine: section.start_line,
        endLine: section.end_line,
        // A whole read covers every section; a ranged read the sections it overlaps.
        reads: reads.filter((r) => r.whole === 1 || (r.start_line !== null && r.start_line <= section.end_line && (r.end_line ?? Infinity) >= section.start_line)).length,
      })),
      readMapping: {
        mapped: reads.length,
        assumed: reads.filter((r) => r.version === "assumed").length,
        changedSince: allReads.length - versioned.length,
        rangeUnknown: versioned.length - reads.length,
      },
    });
  }
  return out;
}
