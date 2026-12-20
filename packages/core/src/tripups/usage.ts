import type { Agent, DocumentUsage, Scope } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { scopeFilter } from "./query.ts";
import { VERSION_SEEN_SQL } from "./versions.ts";

/**
 * Skills and docs (docs/ARCHITECTURE.md, UI): touches per document and agent, and reads per
 * section of the current version. The share of touches per agent is the agent skew column.
 * Read-only documents (plugins, synced) are listed only when something touched them. Reads are
 * direct reads of the document (not reads of other files in its skill); the section heatmap counts
 * only reads of the version on disk now, since its sections are that version's.
 */
export function documentUsage(db: Db, scope: Scope | null): DocumentUsage[] {
  const filter = scopeFilter(scope, "d.project_id");
  const docs = db
    .prepare(
      `SELECT d.id, d.scope, d.project_id, d.path, d.rel_path, d.kind, d.skill_name, d.read_only, d.current_hash
       FROM documents d WHERE d.gone_at IS NULL AND ${filter.sql} ORDER BY d.rel_path`,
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
      `SELECT t.document_id, s.agent, count(*) AS touches, sum(e.kind = 'read' AND t.direct = 1) AS reads, max(e.ts) AS last
       FROM document_touches t JOIN events e ON e.id = t.event_id JOIN sessions s ON s.id = t.session_id GROUP BY t.document_id, s.agent`,
    )
    .all() as Array<{ document_id: number; agent: Agent; touches: number; reads: number; last: string }>;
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
  const readsOf = db.prepare(
    `SELECT e.start_line, e.end_line, json_extract(e.data, '$.whole') AS whole
     FROM document_touches t JOIN events e ON e.id = t.event_id JOIN documents d ON d.id = t.document_id
     WHERE t.document_id = ? AND t.direct = 1 AND e.kind = 'read' AND json_extract(e.data, '$.exact') AND ${VERSION_SEEN_SQL} = d.current_hash`,
  );

  const out: DocumentUsage[] = [];
  for (const doc of docs) {
    const rows = byDoc.get(doc.id) ?? [];
    if (doc.read_only === 1 && rows.length === 0) continue;
    const reads = rows.length > 0 ? (readsOf.all(doc.id) as Array<{ start_line: number | null; end_line: number | null; whole: number }>) : [];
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
    });
  }
  return out;
}
