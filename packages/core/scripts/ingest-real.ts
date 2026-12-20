/**
 * Ingests this Mac's real agent logs into a temporary data dir and prints what landed where.
 * Reads ~/.claude, ~/.codex, ~/.gemini; never writes there. Pass --keep to keep the data dir.
 *
 *   pnpm --filter @tripup/core ingest:real
 */
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { startCore } from "../src/index.ts";

const keep = process.argv.includes("--keep");
const dataDir = mkdtempSync(join(tmpdir(), "tripup-real-"));
const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();

// A main-thread heartbeat: if ingest blocked the main thread, these ticks would stall.
let ticks = 0;
const heartbeat = setInterval(() => ticks++, 100);

const started = performance.now();
const core = await startCore({ home: homedir(), dataDir }, { watch: false, intervalMs: 0, initialSweep: false });
const first = await core.ingest.sweep();
const firstMs = performance.now() - started;
const secondStarted = performance.now();
const second = await core.ingest.sweep();
const secondMs = performance.now() - secondStarted;
clearInterval(heartbeat);
delay.disable();

const db = core.db;
const all = (sql: string, ...params: Array<string | number>) => db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
const table = (title: string, rows: Array<Record<string, unknown>>) => {
  console.log(`\n## ${title}`);
  if (rows.length === 0) console.log("(none)");
  else console.table(rows);
};

console.log(`data dir: ${dataDir}${keep ? " (kept)" : " (deleted at exit)"}`);
console.log(`first sweep: ${(firstMs / 1000).toFixed(1)} s, ${first.filesIngested} files ingested, ${first.filesFailed} failed, ${(first.bytesRead / 1e9).toFixed(2)} GB read`);
console.log(`second sweep (nothing changed): ${secondMs.toFixed(0)} ms, ${second.filesIngested} files ingested`);
console.log(`peak RSS (process, incl. worker): ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB`);
console.log(
  `main thread event-loop delay: p50 ${(delay.percentile(50) / 1e6).toFixed(1)} ms, p99 ${(delay.percentile(99) / 1e6).toFixed(1)} ms, max ${(delay.max / 1e6).toFixed(1)} ms; heartbeat ${ticks} ticks of ~${Math.floor((firstMs + secondMs) / 100)} expected`,
);

table(
  "Source files by agent",
  all(`SELECT agent, role, count(*) AS files, sum(gone_at IS NOT NULL) AS gone, sum(error IS NOT NULL) AS errors, sum(parse_errors) AS parse_errors
       FROM source_files GROUP BY agent, role ORDER BY agent, role`),
);
table(
  "Sessions by agent",
  all(`SELECT agent, count(*) AS sessions, sum(project_status = 'resolved') AS resolved, sum(project_status = 'unassigned') AS unassigned,
         sum(project_status = 'ignored') AS ignored, sum(cwd IS NULL) AS no_cwd FROM sessions GROUP BY agent`),
);
table(
  "Sessions by project (top 25, unassigned included)",
  all(`SELECT coalesce(p.name, '(' || s.project_status || ')') AS project, count(*) AS sessions,
         sum(s.agent = 'claude') AS claude, sum(s.agent = 'codex') AS codex, sum(s.agent = 'antigravity') AS antigravity,
         group_concat(DISTINCT s.project_via) AS via
       FROM sessions s LEFT JOIN projects p ON p.id = s.project_id GROUP BY 1 ORDER BY sessions DESC LIMIT 25`),
);
table("Events by kind", all("SELECT kind, count(*) AS events FROM events GROUP BY kind ORDER BY events DESC"));
table(
  "Reads by via and evidence",
  all(`SELECT json_extract(data, '$.via') AS via, sum(json_extract(data, '$.exact')) AS exact, count(*) AS reads,
         sum(result_evidence = 'ok') AS ok, sum(result_evidence = 'past_end') AS past_end, sum(result_evidence = 'empty') AS empty,
         sum(result_evidence = 'missing') AS missing, sum(result_evidence = 'error') AS error, sum(result_evidence IS NULL) AS no_result
       FROM events WHERE kind = 'read' GROUP BY via ORDER BY reads DESC LIMIT 15`),
);
const filterTotals: Record<string, number> = {};
for (const row of all("SELECT filter_counts FROM source_files")) {
  for (const [reason, n] of Object.entries(JSON.parse(row.filter_counts as string) as Record<string, number>)) {
    filterTotals[reason] = (filterTotals[reason] ?? 0) + n;
  }
}
table("User-role text filtered out (by reason)", Object.entries(filterTotals).map(([reason, records]) => ({ reason, records })));
table(
  "Read tool 'shorter than the provided offset' / past_end evidence",
  all(`SELECT s.agent, s.external_id AS session, e.path, e.start_line, e.end_line, e.result_lines, e.ts
       FROM events e JOIN sessions s ON s.id = e.session_id WHERE e.result_evidence = 'past_end' ORDER BY e.ts`),
);
table(
  "Empty single-file ranged reads starting past line 1 (top 10 paths)",
  all(`SELECT path, count(*) AS reads FROM events WHERE kind = 'read' AND result_evidence = 'empty' AND start_line > 1
       GROUP BY path ORDER BY reads DESC LIMIT 10`),
);
table(
  "Exact reads of catalog documents starting past today's line count (the catalog attributes, evidence decides)",
  all(`SELECT d.rel_path AS document, v.line_count AS lines_now, count(*) AS reads, min(e.start_line) AS min_start,
         group_concat(DISTINCT e.result_evidence) AS evidence, sum(e.result_lines > 0) AS returned_lines
       FROM events e JOIN documents d ON d.path = e.path JOIN document_versions v ON v.document_id = d.id AND v.hash = d.current_hash
       WHERE e.kind = 'read' AND json_extract(e.data, '$.exact') AND e.start_line > v.line_count
       GROUP BY d.id ORDER BY reads DESC LIMIT 10`),
);
table(
  "Catalog",
  all(`SELECT scope, read_only, count(*) AS documents, sum(gone_at IS NOT NULL) AS gone,
         (SELECT count(*) FROM document_versions v JOIN documents d2 ON d2.id = v.document_id WHERE d2.scope = d.scope AND d2.read_only = d.read_only) AS versions
       FROM documents d GROUP BY scope, read_only`),
);
table(
  "Session documents",
  all(`SELECT count(DISTINCT session_id) AS sessions, count(*) AS rows, sum(hash IS NULL) AS absent_at_root FROM session_documents`),
);
if (first.errors.length > 0) table("Ingest errors (first 10)", first.errors.slice(0, 10));

await core.close();
if (!keep) rmSync(dataDir, { recursive: true, force: true });
