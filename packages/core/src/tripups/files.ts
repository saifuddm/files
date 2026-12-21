import { fileKind, type Agent, type FileKind, type FileList, type FileUsage } from "@tripup/contracts";
import type { Db } from "../db/open.ts";

/** At most this many files, most touched first: a large repository has more files than anyone reads in a list. */
export const MAX_FILES = 1000;

/**
 * Files (docs/ARCHITECTURE.md, UI): every file agents read or edited in a project (file_touches),
 * with touches by agent, the sessions that touched it, and the corrections that blamed it. `query`
 * keeps the paths that contain it, ignoring case; `total` counts every match, listed or not.
 */
export function fileUsage(db: Db, projectId: number, kind: FileKind | null = null, query = ""): FileList {
  const touches = db
    .prepare(
      `SELECT ft.rel_path, s.agent, ft.kind, count(*) AS n, min(e.ts) AS first, max(e.ts) AS last
       FROM file_touches ft JOIN sessions s ON s.id = ft.session_id JOIN events e ON e.id = ft.event_id
       WHERE ft.project_id = ? GROUP BY ft.rel_path, s.agent, ft.kind`,
    )
    .all(projectId) as Array<{ rel_path: string; agent: Agent; kind: "read" | "edit"; n: number; first: string; last: string }>;
  const sessions = new Map(
    (db.prepare("SELECT rel_path, count(DISTINCT session_id) AS n FROM file_touches WHERE project_id = ? GROUP BY rel_path").all(projectId) as Array<{ rel_path: string; n: number }>).map(
      (row) => [row.rel_path, row.n],
    ),
  );
  const blamed = new Map(
    (db
      .prepare("SELECT c.source_rel, count(*) AS n FROM corrections c JOIN sessions s ON s.id = c.session_id WHERE s.project_id = ? AND c.source_rel IS NOT NULL GROUP BY c.source_rel")
      .all(projectId) as Array<{ source_rel: string; n: number }>).map((row) => [row.source_rel, row.n]),
  );
  const tripups = new Map(
    (db.prepare("SELECT DISTINCT subject, tripup_key FROM findings WHERE detector = 'misled_by_file' AND scope_project_id = ?").all(projectId) as Array<{ subject: string; tripup_key: string }>).map(
      (row) => [row.subject, row.tripup_key],
    ),
  );
  const files = new Map<string, FileUsage>();
  for (const row of touches) {
    let file = files.get(row.rel_path);
    if (!file) {
      file = {
        relPath: row.rel_path,
        kind: fileKind(row.rel_path),
        touches: 0,
        reads: 0,
        edits: 0,
        sessions: sessions.get(row.rel_path) ?? 0,
        firstTouched: row.first,
        lastTouched: row.last,
        byAgent: {},
        blamed: blamed.get(row.rel_path) ?? 0,
        tripupKey: tripups.get(row.rel_path) ?? null,
      };
      files.set(row.rel_path, file);
    }
    file.touches += row.n;
    if (row.kind === "read") file.reads += row.n;
    else file.edits += row.n;
    file.byAgent[row.agent] = (file.byAgent[row.agent] ?? 0) + row.n;
    if (row.first < file.firstTouched) file.firstTouched = row.first;
    if (row.last > file.lastTouched) file.lastTouched = row.last;
  }
  const needle = query.trim().toLowerCase();
  const matching = [...files.values()].filter((file) => (kind === null || file.kind === kind) && (needle === "" || file.relPath.toLowerCase().includes(needle)));
  return {
    files: matching.sort((a, b) => b.blamed - a.blamed || b.touches - a.touches || a.relPath.localeCompare(b.relPath)).slice(0, MAX_FILES),
    total: matching.length,
  };
}
