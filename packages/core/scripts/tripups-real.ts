/**
 * Starts the core against this Mac's real agent logs on a temporary data dir, waits for ingest and
 * detection, and prints the trip-ups it finds through the HTTP API, by detector and scope.
 * Reads ~/.claude, ~/.codex, ~/.gemini; never writes there.
 *
 *   pnpm --filter @tripup/core tripups:real [--keep] [--data-dir <dir>] [--evidence]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createApiClient } from "@tripup/contracts";
import { startCore } from "../src/index.ts";

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const showEvidence = args.includes("--evidence");
const dataDirArg = args[args.indexOf("--data-dir") + 1];
const dataDir = args.includes("--data-dir") && dataDirArg ? dataDirArg : mkdtempSync(join(tmpdir(), "tripup-real-"));

const started = performance.now();
const core = await startCore({ home: homedir(), dataDir }, { watch: false, intervalMs: 0, initialSweep: false });
const client = createApiClient({ baseUrl: core.url, token: core.info.token });
try {
  const stats = await client.scan();
  console.log(`data dir: ${dataDir}${keep ? " (kept)" : ""}`);
  console.log(
    `scan: ${((performance.now() - started) / 1000).toFixed(1)} s, ${stats.filesIngested} files ingested, ${stats.sessionsDetected} sessions detected, ${stats.sessionsClassified} classified`,
  );
  const scopes = await client.scopes();
  const label = new Map(scopes.map((scope) => [scope.key, scope.label]));
  const tripups = await client.tripups();

  const byDetector = new Map<string, { tripups: number; sessions: number; findings: number }>();
  for (const t of tripups) {
    const key = `${t.detector}\t${label.get(t.scope.kind === "global" ? "global" : `project:${t.scope.projectId}`)}`;
    const row = byDetector.get(key) ?? { tripups: 0, sessions: 0, findings: 0 };
    row.tripups++;
    row.sessions += t.sessions;
    row.findings += t.findings;
    byDetector.set(key, row);
  }
  console.log("\n## Trip-ups by detector and scope");
  console.table(
    [...byDetector].sort().map(([key, row]) => {
      const [detector, scope] = key.split("\t");
      return { detector, scope, ...row };
    }),
  );
  console.log("\n## Trip-ups");
  console.table(
    tripups.map((t) => ({
      detector: t.detector,
      scope: label.get(t.scope.kind === "global" ? "global" : `project:${t.scope.projectId}`),
      title: t.title.length > 90 ? `${t.title.slice(0, 89)}…` : t.title,
      sessions: t.sessions,
      findings: t.findings,
      agents: t.agents.join(","),
      applicable: t.applicable,
    })),
  );
  if (showEvidence) {
    for (const t of tripups.filter((t) => t.detector !== "unused_skill")) {
      const detail = await client.tripup(t.key);
      console.log(`\n### ${t.title} (${t.key})`);
      for (const item of detail.evidence.slice(0, 3)) console.log(`- ${item.ts} ${item.agent} session ${item.sessionId}: ${item.action}\n    → ${item.excerpt ?? ""}`);
    }
  }
} finally {
  await core.close();
  if (!keep && !args.includes("--data-dir")) rmSync(dataDir, { recursive: true, force: true });
}
