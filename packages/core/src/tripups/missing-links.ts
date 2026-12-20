import { basename } from "node:path";
import type { Db } from "../db/open.ts";
import { readTextOrNull } from "../fs.ts";

/**
 * For a missing_file trip-up: which missing paths the skill links to (one of its files names them)
 * and which an agent guessed (nothing in the skill names them). Only a linked path is fixed by
 * editing the link; guessed paths are evidence that the skill needs an index of its files.
 * Reads the skill's files as they are on disk now.
 */
export interface MissingLinks {
  /** The skill's files, with whether Tripup may edit them. */
  files: Array<{ path: string; readOnly: boolean; mentions: string[] }>;
  linked: string[];
  guessed: string[];
}

export function missingLinks(db: Db, skillDocumentId: number | null, members: readonly string[]): MissingLinks {
  const rows = db
    .prepare("SELECT path, read_only FROM documents WHERE skill_dir = (SELECT skill_dir FROM documents WHERE id = ?) AND gone_at IS NULL ORDER BY path")
    .all(skillDocumentId ?? -1) as Array<{ path: string; read_only: number }>;
  const files = rows.map((row) => {
    const text = readTextOrNull(row.path) ?? "";
    return { path: row.path, readOnly: row.read_only === 1, mentions: members.filter((member) => text.includes(basename(member))) };
  });
  const mentioned = new Set(files.flatMap((file) => file.mentions));
  return { files, linked: members.filter((m) => mentioned.has(m)), guessed: members.filter((m) => !mentioned.has(m)) };
}
