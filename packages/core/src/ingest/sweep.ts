import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, normalize, relative } from "node:path";
import type { Agent, SweepStats } from "@tripup/contracts";
import { discoverGlobalDocuments, discoverProjectDocuments, globalRoots, PROJECT_SKILL_DIRS, type CatalogFile } from "../catalog/discover.ts";
import { CatalogStore } from "../catalog/store.ts";
import { openDatabase, transaction, type Db } from "../db/open.ts";
import { realpathOfMaybeMissing, realpathOrNull } from "../fs.ts";
import { DB_FILE_NAME, providerRunDir, sourceRoots, type CorePaths } from "../paths.ts";
import { normalizeRemote, ProjectResolver } from "../projects/resolve.ts";
import type { AdapterEnv } from "./adapter.ts";
import { ANTIGRAVITY_PARSER_VERSION } from "./antigravity.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import { discoverSources } from "./discover.ts";
import { ingestAntigravity, ingestJsonl, needsIngest, type DiscoveredFile } from "./ingest-file.ts";
import { IngestStore } from "./store.ts";
import { Detection, type DetectionOptions } from "../detect/run.ts";
import { resolveProjectFile, TrackedFiles } from "../detect/blamable.ts";
import { createProviders, OLLAMA_URL, type Providers } from "../providers/index.ts";
import { SettingsStore } from "../settings.ts";

const PARSER_VERSIONS: Record<Agent, number> = {
  claude: claudeAdapter.parserVersion,
  codex: codexAdapter.parserVersion,
  antigravity: ANTIGRAVITY_PARSER_VERSION,
};
const CALL_TOOLS_LIMIT = 100_000;

export interface SweepOptions extends DetectionOptions {
  /** Test seam: providers for repeated_correction classification. */
  providers?: Providers;
}

export interface WatchPath {
  path: string;
  recursive: boolean;
}

export interface SweepOutcome {
  stats: SweepStats;
  /** What the watcher should follow: source and skill roots recursively, project roots for AGENTS.md/CLAUDE.md. */
  watchPaths: WatchPath[];
}

/**
 * One pass of all background work (docs/ARCHITECTURE.md, Process model): ingest changed source files
 * newest first, resolve projects, sync the catalog, capture session documents. Owns the worker's
 * SQLite connection, the bulk writer.
 */
export class Sweeper {
  private readonly db: Db;
  private readonly home: string;
  private readonly ingest: IngestStore;
  private readonly catalog: CatalogStore;
  private readonly resolver: ProjectResolver;
  private readonly realpaths = new Map<string, string>();
  /** Tool names of recent calls; misses fall back to the stored events. */
  private readonly callTools = new Map<string, string>();
  private readonly env: AdapterEnv;
  private readonly settings: SettingsStore;
  private readonly detection: Detection;

  constructor(paths: CorePaths, options: SweepOptions = {}) {
    this.home = paths.home;
    this.db = openDatabase(join(paths.dataDir, DB_FILE_NAME));
    const runDir = providerRunDir(paths.dataDir);
    mkdirSync(runDir, { recursive: true });
    this.ingest = new IngestStore(this.db, realpathOrNull(runDir) ?? runDir);
    this.settings = new SettingsStore(this.db, options.providers ?? createProviders({ home: paths.home, runDir, ollamaUrl: OLLAMA_URL }));
    this.catalog = new CatalogStore(this.db);
    this.resolver = new ProjectResolver(paths.home);
    this.env = {
      home: paths.home,
      toolOf: (callId) => this.callTools.get(callId) ?? this.ingest.toolOfCall(callId),
      rememberTool: (callId, tool) => this.callTools.set(callId, tool),
      realpath: (path) => {
        let real = this.realpaths.get(path);
        if (real === undefined) {
          real = realpathOfMaybeMissing(path) ?? normalize(path);
          this.realpaths.set(path, real);
        }
        return real;
      },
    };
    this.detection = new Detection(this.db, { home: paths.home, realpath: this.env.realpath }, this.settings, options);
  }

  close() {
    this.db.close();
  }

  /** `signal` stops the sweep between files and cancels classification (the core is stopping). */
  async sweep(onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<SweepOutcome> {
    const startedAt = new Date();
    const stats: SweepStats = {
      startedAt: startedAt.toISOString(),
      elapsedMs: 0,
      filesSeen: 0,
      filesIngested: 0,
      filesFailed: 0,
      filesGone: 0,
      bytesRead: 0,
      eventsInserted: 0,
      eventsStored: 0,
      parseErrors: 0,
      sessionsResolved: 0,
      documentsChanged: 0,
      sessionsDetected: 0,
      sessionsClassified: 0,
      classificationsFailed: 0,
      errors: [],
    };
    this.realpaths.clear();
    if (this.callTools.size > CALL_TOOLS_LIMIT) this.callTools.clear();
    this.resolver.newSweep();

    const sources = this.settings.sources();
    const files = discoverSources(this.home).filter((file) => sources[file.agent]);
    stats.filesSeen = files.length;
    const rows = new Map(this.ingest.allSourceFiles().map((row) => [row.path, row]));
    const onDisk = new Set(files.map((file) => file.path));
    const now = startedAt.toISOString();
    transaction(this.db, () => {
      for (const row of rows.values()) {
        if (!onDisk.has(row.path) && row.gone_at === null) {
          this.ingest.markGone(row.id, now);
          stats.filesGone++;
        }
      }
    });

    const pending = files
      .filter((file) => needsIngest(file, rows.get(file.path), PARSER_VERSIONS[file.agent]))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const [index, file] of pending.entries()) {
      signal?.throwIfAborted();
      try {
        const result = await this.ingestFile(file);
        stats.filesIngested++;
        stats.bytesRead += result.bytesRead;
        stats.eventsInserted += result.eventsInserted;
        stats.parseErrors += result.parseErrors;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stats.filesFailed++;
        stats.errors.push({ path: file.path, agent: file.agent, message });
        this.ingest.markError(this.ingest.sourceFile(file.path, file.agent, file.role).id, message);
      }
      if (onProgress && (index % 50 === 49 || index === pending.length - 1)) onProgress(index + 1, pending.length);
    }

    stats.sessionsResolved = this.resolveSessions();
    stats.documentsChanged = this.syncCatalog();
    this.captureSessionDocuments();
    signal?.throwIfAborted();
    Object.assign(stats, await this.detection.run(signal));
    stats.eventsStored = (this.db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n;
    stats.elapsedMs = Date.now() - startedAt.getTime();
    return { stats, watchPaths: this.watchPaths() };
  }

  private ingestFile(file: DiscoveredFile) {
    switch (file.agent) {
      case "claude":
        return ingestJsonl(this.ingest, claudeAdapter, file, this.env);
      case "codex":
        return ingestJsonl(this.ingest, codexAdapter, file, this.env);
      case "antigravity":
        return Promise.resolve(ingestAntigravity(this.ingest, file, this.env));
    }
  }

  /**
   * Resolves pending and unassigned sessions; failures stay unassigned and are retried next sweep.
   * Resolution reads the filesystem, so it runs before the (SQL-only) write transaction.
   */
  private resolveSessions(): number {
    const sessions = this.db
      .prepare("SELECT id, cwd, git_remote FROM sessions WHERE project_status IN ('pending', 'unassigned')")
      .all() as Array<{ id: number; cwd: string | null; git_remote: string | null }>;
    if (sessions.length === 0) return 0;
    const projects = this.db.prepare("SELECT id, root, remote_url FROM projects").all() as Array<{ id: number; root: string; remote_url: string | null }>;
    const byRoot = new Map(projects.map((project) => [project.root, project.id]));
    const knownRemotes = new Map(projects.filter((p) => p.remote_url).map((p) => [normalizeRemote(p.remote_url!), p.root]));
    const resolutions = sessions.map((session) => {
      const resolution = session.cwd ? this.resolver.resolve(session.cwd, session.git_remote, knownRemotes) : null;
      if (resolution?.remoteUrl) knownRemotes.set(normalizeRemote(resolution.remoteUrl), resolution.project);
      return { session, resolution };
    });
    const insertProject = this.db.prepare(
      "INSERT INTO projects (root, name, remote_url, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (root) DO UPDATE SET remote_url = coalesce(projects.remote_url, excluded.remote_url) RETURNING id",
    );
    const resolved = this.db.prepare("UPDATE sessions SET project_id = ?, project_status = 'resolved', project_via = ?, root = ? WHERE id = ?");
    const redetect = this.db.prepare("DELETE FROM session_detections WHERE session_id = ? AND detector != 'repeated_correction'");
    const unassigned = this.db.prepare("UPDATE sessions SET project_status = 'unassigned' WHERE id = ?");
    let count = 0;
    transaction(this.db, () => {
      for (const { session, resolution } of resolutions) {
        if (!resolution) {
          unassigned.run(session.id);
          continue;
        }
        let projectId = byRoot.get(resolution.project);
        if (projectId === undefined || resolution.remoteUrl) {
          projectId = (insertProject.get(resolution.project, basename(resolution.project), resolution.remoteUrl, new Date().toISOString()) as { id: number }).id;
          byRoot.set(resolution.project, projectId);
        }
        resolved.run(projectId, resolution.via, resolution.root, session.id);
        redetect.run(session.id);
        count++;
      }
    });
    return count;
  }

  private projectRoots(): Array<{ id: number; root: string }> {
    // The home directory as a "project" would swallow every global document.
    return (this.db.prepare("SELECT id, root FROM projects").all() as Array<{ id: number; root: string }>).filter(
      (project) => project.root !== this.home,
    );
  }

  private syncCatalog(): number {
    const sync = (scope: "global" | "project", projectId: number | null, files: CatalogFile[]) => {
      const plan = this.catalog.planScope(scope, projectId, files);
      return plan.changed.length + plan.gone.length === 0 ? 0 : transaction(this.db, () => this.catalog.applyScope(plan));
    };
    let changed = sync("global", null, discoverGlobalDocuments(this.home));
    // A blamed file joins its project's catalog once a fix is generated for it, so follow-up can see which sessions had the fix.
    const repoFiles = this.db.prepare(
      `SELECT rel_path FROM documents WHERE project_id = ? AND kind = 'repo_file'
       UNION SELECT subject FROM fix_proposals WHERE detector = 'misled_by_file' AND scope_project_id = ?`,
    );
    const tracked = new TrackedFiles();
    for (const project of this.projectRoots()) {
      if (!existsSync(project.root)) continue;
      // Only files that resolve to themselves inside the project, tracked and blamable; the catalog reads them.
      const paths = (repoFiles.all(project.id, project.id) as Array<{ rel_path: string }>)
        .map((row) => row.rel_path)
        .filter((rel) => {
          const real = resolveProjectFile(rel, [project.root], tracked);
          const realRoot = realpathOrNull(project.root);
          return real !== null && realRoot !== null && relative(realRoot, real) === rel;
        });
      changed += sync("project", project.id, discoverProjectDocuments(project.root, paths));
    }
    return changed;
  }

  private captureSessionDocuments() {
    const sessions = this.db
      .prepare(
        `SELECT s.id, s.root, s.project_id, p.root AS project_root FROM sessions s JOIN projects p ON p.id = s.project_id
         WHERE s.project_status = 'resolved' AND s.root IS NOT NULL AND s.documents_captured_at IS NULL AND p.root != ?`,
      )
      .all(this.home) as Array<{ id: number; root: string; project_id: number; project_root: string }>;
    for (const session of sessions) {
      if (!existsSync(session.root)) continue;
      const plan = this.catalog.planCapture(session.id, session.project_id, session.project_root, session.root);
      if (plan) transaction(this.db, () => this.catalog.applyCapture(plan, new Date().toISOString()));
    }
  }

  private watchPaths(): WatchPath[] {
    const recursive = (path: string) => ({ path, recursive: true });
    const paths: WatchPath[] = [
      ...Object.values(sourceRoots(this.home)).flat().map(recursive),
      ...globalRoots(this.home).skillRoots.map((root) => recursive(root.dir)),
      ...globalRoots(this.home).instructionFiles.map((file) => ({ path: dirname(file), recursive: false })),
    ];
    for (const project of this.projectRoots()) {
      paths.push({ path: project.root, recursive: false }, ...PROJECT_SKILL_DIRS.map((dir) => recursive(join(project.root, dir))));
    }
    return paths.filter((watch) => existsSync(watch.path));
  }
}
