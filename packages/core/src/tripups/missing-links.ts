import { basename, dirname, isAbsolute, relative } from "node:path";
import type { Db } from "../db/open.ts";
import { readTextOrNull } from "../fs.ts";

/**
 * For a missing_file trip-up: which missing paths the skill links to (one of its files names them)
 * and which an agent guessed (nothing in the skill names them). Only a linked path is fixed by
 * editing the link; guessed paths are evidence that the skill needs an index of its files.
 * Reads the skill's files as they are on disk now.
 *
 * A file names a missing path when its text has the path relative to the skill's directory
 * (`references/gone.md`) or relative to the file's own directory (`gone.md` in a file under
 * `references/`). A bare file name elsewhere is not a link to it: `css-templates.md` in SKILL.md
 * names the file next to SKILL.md, not `references/css-templates.md`, so a corrected link (or a
 * correct link that an agent prefixed with a guessed directory) is not reported as stale.
 */
export interface MissingLinks {
  /** The skill's files, with whether Tripup may edit them. */
  files: Array<{ path: string; readOnly: boolean; mentions: string[] }>;
  linked: string[];
  guessed: string[];
  /** Each member's path relative to the skill's directory (its file name when that is unknown). */
  inSkill: Map<string, string>;
}

export function missingLinks(db: Db, skillDocumentId: number | null, members: readonly string[]): MissingLinks {
  const skill = db.prepare("SELECT skill_dir, rel_path FROM documents WHERE id = ?").get(skillDocumentId ?? -1) as { skill_dir: string | null; rel_path: string } | undefined;
  // Members are absolute for global skills and project-relative for project skills (detectors.ts, skillSubjectPath).
  const inSkill = new Map(
    members.map((member) => {
      const rel = !skill?.skill_dir ? null : isAbsolute(member) ? relative(skill.skill_dir, member) : relative(dirname(skill.rel_path), member);
      return [member, rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : basename(member)];
    }),
  );
  const rows = db
    .prepare("SELECT path, read_only FROM documents WHERE skill_dir = (SELECT skill_dir FROM documents WHERE id = ?) AND gone_at IS NULL ORDER BY path")
    .all(skillDocumentId ?? -1) as Array<{ path: string; read_only: number }>;
  const files = rows.map((row) => {
    const text = readTextOrNull(row.path) ?? "";
    const fileDir = skill?.skill_dir ? dirname(relative(skill.skill_dir, row.path)) : ".";
    const names = (member: string) => {
      const rel = inSkill.get(member)!;
      return text.includes(rel) || (fileDir !== "." && text.includes(relative(fileDir, rel)));
    };
    return { path: row.path, readOnly: row.read_only === 1, mentions: members.filter(names) };
  });
  const mentioned = new Set(files.flatMap((file) => file.mentions));
  return { files, linked: members.filter((m) => mentioned.has(m)), guessed: members.filter((m) => !mentioned.has(m)), inSkill };
}
