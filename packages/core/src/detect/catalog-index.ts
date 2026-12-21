import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { DocumentKind } from "@tripup/contracts";
import type { Db } from "../db/open.ts";

/**
 * The catalog as detection sees it: which document (or skill) an event's path belongs to. The catalog
 * attributes events; it never makes a detector fire (docs/ARCHITECTURE.md, Detectors).
 *
 * Project documents are stored at the main checkout's path, but a session in a worktree reads
 * `<worktree>/AGENTS.md`: paths under the session's root are matched by their path relative to it.
 */

export interface IndexedDocument {
  id: number;
  scope: "global" | "project";
  projectId: number | null;
  path: string;
  relPath: string;
  kind: DocumentKind;
  skillName: string | null;
  skillDir: string | null;
  readOnly: boolean;
  firstObservedAt: string;
  /** A SKILL.md that makes its skill manual-only (`disable-model-invocation: true`). */
  userOnly: boolean;
}

export interface Skill {
  name: string;
  /** Realpath of the skill directory (main checkout for project skills). */
  dir: string;
  /** Project skills: the directory relative to the project root. */
  relDir: string | null;
  scope: "global" | "project";
  projectId: number | null;
  readOnly: boolean;
  /** Read-only skills roll up by where they come from (`plugin cache/market/name`, synced, Codex system). */
  source: string | null;
  skillMd: IndexedDocument | null;
  documents: IndexedDocument[];
  /** Only its user invokes it (SKILL.md sets `disable-model-invocation: true`): agents never load it on their own. */
  userOnly: boolean;
}

/** Where a session ran: project documents under its root are matched by relative path. */
export interface SessionPlace {
  projectId: number | null;
  root: string | null;
}

export class CatalogIndex {
  readonly documents: IndexedDocument[];
  readonly skills: Skill[];
  private readonly byPath = new Map<string, IndexedDocument>();
  private readonly byProjectRel = new Map<string, IndexedDocument>();
  private readonly globalSkillByDir = new Map<string, Skill>();
  private readonly projectSkillByRel = new Map<string, Skill>();
  private readonly skillsByName = new Map<string, Skill[]>();
  private readonly projectRoots: Map<number, string>;

  constructor(documents: IndexedDocument[], projectRoots: Map<number, string>) {
    this.documents = documents;
    this.projectRoots = projectRoots;
    const skills = new Map<string, Skill>();
    for (const doc of documents) {
      this.byPath.set(doc.path, doc);
      if (doc.scope === "project") this.byProjectRel.set(`${doc.projectId}:${doc.relPath}`, doc);
      if (!doc.skillDir || !doc.skillName) continue;
      let skill = skills.get(doc.skillDir);
      if (!skill) {
        const root = doc.projectId === null ? null : projectRoots.get(doc.projectId);
        skill = {
          name: doc.skillName,
          dir: doc.skillDir,
          relDir: root ? relative(root, doc.skillDir) : null,
          scope: doc.scope,
          projectId: doc.projectId,
          readOnly: doc.readOnly,
          source: doc.readOnly ? readOnlySource(doc.skillDir) : null,
          skillMd: null,
          documents: [],
          userOnly: false,
        };
        skills.set(doc.skillDir, skill);
      }
      skill.documents.push(doc);
      if (doc.path === join(doc.skillDir, "SKILL.md")) {
        skill.skillMd = doc;
        skill.userOnly = doc.userOnly;
      }
    }
    this.skills = [...skills.values()];
    for (const skill of this.skills) {
      if (skill.scope === "global") this.globalSkillByDir.set(skill.dir, skill);
      else if (skill.relDir !== null) this.projectSkillByRel.set(`${skill.projectId}:${skill.relDir}`, skill);
      const named = this.skillsByName.get(skill.name) ?? [];
      named.push(skill);
      this.skillsByName.set(skill.name, named);
    }
  }

  static load(db: Db): CatalogIndex {
    const rows = db
      .prepare(
        `SELECT id, scope, project_id, path, rel_path, kind, skill_name, skill_dir, read_only, first_observed_at, user_only
         FROM documents WHERE gone_at IS NULL`,
      )
      .all() as Array<Record<string, unknown>>;
    const projects = db.prepare("SELECT id, root FROM projects").all() as Array<{ id: number; root: string }>;
    const roots = new Map(projects.map((p) => [p.id, p.root]));
    const documents = rows.map((row): IndexedDocument => {
      const projectId = row.project_id as number | null;
      const relPath = row.rel_path as string;
      const skillName = row.skill_name as string | null;
      return {
        id: row.id as number,
        scope: row.scope as "global" | "project",
        projectId,
        path: row.path as string,
        relPath,
        kind: row.kind as DocumentKind,
        skillName,
        skillDir: (row.skill_dir as string | null) ?? worktreeSkillDir(relPath, skillName, projectId === null ? undefined : roots.get(projectId)),
        readOnly: row.read_only === 1,
        firstObservedAt: row.first_observed_at as string,
        userOnly: row.user_only === 1,
      };
    });
    return new CatalogIndex(documents, roots);
  }

  /** The catalog document at `path`, directly or (for project documents) relative to the session's root. */
  documentFor(path: string, place: SessionPlace): IndexedDocument | null {
    const direct = this.byPath.get(path);
    if (direct) return direct;
    const rel = this.relToRoot(path, place);
    return rel === null ? null : (this.byProjectRel.get(`${place.projectId}:${rel}`) ?? null);
  }

  /** The skill whose directory contains `path` (the directory itself included). */
  skillFor(path: string, place: SessionPlace): Skill | null {
    for (let dir = path; dir !== dirname(dir); dir = dirname(dir)) {
      const global = this.globalSkillByDir.get(dir);
      if (global) return global;
    }
    const rel = this.relToRoot(path, place);
    if (rel === null) return null;
    for (let dir = rel; dir !== "." && dir !== ""; dir = dirname(dir)) {
      const skill = this.projectSkillByRel.get(`${place.projectId}:${dir}`);
      if (skill) return skill;
    }
    return null;
  }

  /**
   * The skill a `Skill` call, slash command, or Codex skill block names: a project skill of the
   * session's project first, then a writable global skill, then a read-only one. `plugin:name`
   * prefers read-only skills from that plugin.
   */
  skillByName(fullName: string, place: SessionPlace): Skill | null {
    const colon = fullName.lastIndexOf(":");
    const name = colon >= 0 ? fullName.slice(colon + 1) : fullName;
    const plugin = colon >= 0 ? fullName.slice(0, colon) : null;
    const candidates = this.skillsByName.get(name) ?? [];
    const rank = (skill: Skill) => {
      if (plugin && skill.source?.includes(`/${plugin}`)) return 0;
      if (skill.scope === "project") return skill.projectId === place.projectId ? 1 : 9;
      return skill.readOnly ? 3 : 2;
    };
    const best = [...candidates].sort((a, b) => rank(a) - rank(b))[0];
    return best && rank(best) < 9 ? best : null;
  }

  projectRoot(projectId: number): string | null {
    return this.projectRoots.get(projectId) ?? null;
  }

  /** `path` relative to the session's root (the worktree it ran in), or null outside it or without a project. */
  relToRoot(path: string, place: SessionPlace): string | null {
    if (place.projectId === null || !place.root || !isAbsolute(path)) return null;
    const rel = relative(place.root, path);
    return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? null : rel;
  }

  /**
   * `path` relative to the session's root, else (a worktree session reading the main checkout by its
   * absolute path) to the project's root: one file whichever checkout the session read it in.
   */
  relToProject(path: string, place: SessionPlace): string | null {
    const rel = this.relToRoot(path, place);
    if (rel !== null || place.projectId === null) return rel;
    const projectRoot = this.projectRoot(place.projectId);
    return projectRoot && projectRoot !== place.root ? this.relToRoot(path, { projectId: place.projectId, root: projectRoot }) : null;
  }
}

/** Documents found only in a worktree carry no skill_dir: it is `<project root>/<…>/skills/<name>`. */
function worktreeSkillDir(relPath: string, skillName: string | null, root: string | undefined): string | null {
  if (!skillName || !root) return null;
  const marker = `skills${sep}${skillName}`;
  const at = relPath.indexOf(marker);
  return at < 0 ? null : join(root, relPath.slice(0, at + marker.length));
}

/** Where a read-only skill comes from, so unused plugin skills roll up into one finding per source. */
function readOnlySource(dir: string): string {
  const plugin = new RegExp(`\\${sep}\\.(claude|codex)\\${sep}plugins\\${sep}cache\\${sep}([^${sep}]+)\\${sep}([^${sep}]+)`).exec(dir);
  if (plugin) return `${plugin[1]} plugin ${plugin[2]}/${plugin[3]}`;
  if (dir.includes(`${sep}.claude${sep}skills${sep}synced${sep}`)) return "claude.ai synced skills";
  if (dir.includes(`${sep}.codex${sep}skills${sep}.system`)) return "Codex system skills";
  return "read-only skills";
}
