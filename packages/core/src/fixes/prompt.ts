import { basename, isAbsolute, join, relative } from "node:path";
import { FIX_LADDER, type FixKind, type TripupDetail } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { readTextOrNull, realpathOrNull } from "../fs.ts";
import { isShareableGlobalPath, resolveProjectFile, sharedTrackedFiles } from "../detect/blamable.ts";
import { missingLinks } from "../tripups/missing-links.ts";

/**
 * The `fix` prompt (docs/ARCHITECTURE.md, Fixes): the trip-up, its evidence, the current content of
 * the documents a fix would most likely change, the ladder, and the rules a valid answer follows.
 * The same text is shown to the user before the first send per scope.
 */

const MAX_DOCUMENT_CHARS = 40_000;
const MAX_TOTAL_CHARS = 120_000;

const LADDER_TEXT: Record<FixKind | "architecture", string> = {
  file_edit:
    "file_edit: correct the file the agent read and was misled by (any file: code, test, doc, config): fix a stale or wrong paragraph, a misleading comment, docstring, or example, or a test expectation that encodes the wrong behavior. Never change what code does; propose architecture for that.",
  doc_edit: "doc_edit: edit the instruction document (AGENTS.md, CLAUDE.md) or the referenced document so the agent finds the right thing.",
  skill_edit: "skill_edit: edit the skill's body or its reference files.",
  skill_description: "skill_description: rewrite the skill's front-matter description so agents load it when they should.",
  remove_reference: "remove_reference: remove or correct a reference that points agents at something wrong or missing.",
  hook: "hook: a hook script that enforces the rule (shown as text; the user installs it).",
  lint_rule: "lint_rule: a lint rule that enforces the rule (shown as text; the user installs it).",
  architecture: "architecture: change the code so the mistake cannot happen (advice only).",
};

export interface PromptDocument {
  path: string;
  content: string;
}

export interface PromptContext {
  /** The writable documents a fix is most likely to change, with their current content. */
  documents: PromptDocument[];
  /** For missing_file: every file the skill has, so a stale reference can be pointed at the right one. */
  skillFiles: string[];
}

/** What the fix prompt shows besides the trip-up: documents a fix would most likely change, and the skill's files. */
export function promptContext(db: Db, tripup: TripupDetail): PromptContext {
  const paths: string[] = [];
  const add = (path: string | null | undefined) => {
    if (path && !paths.includes(path)) paths.push(path);
  };
  // A blamed project file the catalog does not know yet (it joins on the sweep after a fix is generated).
  if (tripup.detector === "misled_by_file" && !tripup.document && tripup.applicable && tripup.scope.kind === "project") {
    const project = db.prepare("SELECT root FROM projects WHERE id = ?").get(tripup.scope.projectId) as { root: string } | undefined;
    if (project) add(resolveProjectFile(tripup.subject, [project.root], sharedTrackedFiles));
  }
  if (tripup.document && !tripup.document.readOnly) {
    add(tripup.document.path);
    if (tripup.document.skillName && basename(tripup.document.path) !== "SKILL.md") add(skillMdOf(db, tripup.document.id));
  }
  const skillFiles: string[] = [];
  if (tripup.detector === "missing_file") {
    // The missing paths are the members; files of the skill that mention one by name hold the stale reference.
    for (const file of missingLinks(db, tripup.document?.id ?? null, tripup.members).files) {
      if (file.readOnly) continue;
      skillFiles.push(file.path);
      if (file.mentions.length > 0) add(file.path);
    }
  }
  for (const loaded of tripup.ruleLoadedIn) add(loaded.path);
  // Instructions in the scope: where a rule or a pointer would go.
  const instructions =
    tripup.scope.kind === "global"
      ? (db.prepare("SELECT path FROM documents WHERE scope = 'global' AND kind = 'instructions' AND gone_at IS NULL AND read_only = 0").all() as Array<{ path: string }>)
      : (db.prepare("SELECT path FROM documents WHERE project_id = ? AND kind = 'instructions' AND gone_at IS NULL").all(tripup.scope.projectId) as Array<{ path: string }>);
  for (const row of instructions) add(row.path);

  const out: PromptDocument[] = [];
  let total = 0;
  const shareable = shareablePaths(db);
  for (const path of paths) {
    if (!shareable(path)) continue;
    const content = readTextOrNull(path);
    if (content === null || total + Math.min(content.length, MAX_DOCUMENT_CHARS) > MAX_TOTAL_CHARS) continue;
    const trimmed = content.length > MAX_DOCUMENT_CHARS ? `${content.slice(0, MAX_DOCUMENT_CHARS)}\n[… truncated …]` : content;
    total += trimmed.length;
    out.push({ path, content: trimmed });
  }
  return { documents: out, skillFiles };
}

/**
 * Whether a file may go into a fix prompt: a global catalog document that is not a secret or binary
 * and is still at its own path (no symlink swapped in); any file under a project's root only when it
 * resolves through resolveProjectFile to itself (tracked by git, blamable, inside the project). The
 * same rule as the classifier's, for every document the prompt shows.
 */
export function shareablePaths(db: Db): (path: string) => boolean {
  const projects = db.prepare("SELECT root FROM projects").all() as Array<{ root: string }>;
  const globalDoc = db.prepare("SELECT 1 FROM documents WHERE path = ? AND scope = 'global' AND gone_at IS NULL");
  return (path) => {
    const real = realpathOrNull(path);
    if (real === null || real !== path) return false;
    for (const { root } of projects) {
      const realRoot = realpathOrNull(root);
      const rel = realRoot ? relative(realRoot, real) : "..";
      if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return resolveProjectFile(rel, [realRoot], sharedTrackedFiles) === real;
    }
    return globalDoc.get(path) !== undefined && isShareableGlobalPath(path);
  };
}

function skillMdOf(db: Db, documentId: number): string | null {
  const row = db.prepare("SELECT skill_dir FROM documents WHERE id = ?").get(documentId) as { skill_dir: string | null } | undefined;
  return row?.skill_dir ? join(row.skill_dir, "SKILL.md") : null;
}

/** Bump when fixPrompt changes what it sends: acknowledgements cover one shape. */
export const FIX_PROMPT_SHAPE = "fix/3";

export function fixPrompt(tripup: TripupDetail, { documents, skillFiles }: PromptContext, previous: { kind: FixKind; summary: string | null } | null): string {
  const evidence = tripup.evidence
    .map((item, i) => [`${i + 1}. ${item.ts} (${item.agent}) ${item.action}`, item.excerpt ? `   result: ${item.excerpt.replaceAll("\n", "\n   ")}` : null].filter(Boolean).join("\n"))
    .join("\n");
  const where = tripup.projects.length > 0 ? tripup.projects.map((p) => `${p.name ?? "(no project)"}: ${p.sessions} sessions`).join(", ") : null;
  const ladder = [...FIX_LADDER, "architecture" as const].map((kind) => `- ${LADDER_TEXT[kind]}`).join("\n");
  const docs = documents.map((doc) => `<document path="${doc.path}">\n${doc.content}\n</document>`).join("\n\n");
  const escalation = previous
    ? `\nThe previous fix (${previous.kind}${previous.summary ? `: ${previous.summary}` : ""}) did not work: agents still trip here. Propose a stronger fix, at least the next rung after ${previous.kind} on the ladder.\n`
    : "";
  const blames = tripup.blames
    .map((blame, i) =>
      [
        `${i + 1}. ${blame.ts} (${blame.agent})${blame.linesRead ? `, after reading lines ${blame.linesRead}` : ""}`,
        `   The developer wrote: ${blame.message.replaceAll("\n", " ")}`,
        `   Rule: ${blame.rule}`,
        blame.quote ? `   The text in the file that misled the agent: ${blame.quote}` : null,
        blame.why ? `   What in the file misled the agent: ${blame.why}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n");
  return `You fix the files coding agents read (instructions, skills, docs, code comments, tests, config) so agents stop tripping over them. Tripup found this trip-up in this developer's agent session logs.

Trip-up: ${tripup.title}
Detector: ${tripup.detector}. ${tripup.explanation}
Seen in ${tripup.sessions} sessions (${tripup.findings} findings) from ${tripup.firstSeen} to ${tripup.lastSeen}${where ? `; ${where}` : ""}.
${tripup.members.length > 0 ? `Members: ${tripup.members.join(", ")}\n` : ""}${skillFiles.length > 0 ? `Files the skill has now:\n${skillFiles.map((path) => `- ${path}`).join("\n")}\n` : ""}
${blames ? `Corrections that blamed this file (newest first):\n${blames}\n\n` : ""}Evidence (newest first):
${evidence || "(none: a scope-level finding)"}
${escalation}
Fix ladder, weakest first:
${ladder}

Current documents:

${docs || "(none)"}

Answer with one fix as JSON:
- kind: the rung you chose (file_edit, doc_edit, skill_edit, skill_description, remove_reference, hook, or lint_rule).
- summary: one sentence a developer reads in a list.
- rationale: why this fixes the trip-up, citing the evidence.
- changes: the files to change. Use absolute paths exactly as in the <document> tags. For an existing file give edits, each { oldText, newText }, where oldText is copied exactly from the current document and occurs exactly once in it (include enough surrounding text to be unique), and set newContent to null. Only for a new file inside an existing skill directory, give newContent with the whole file and an empty edits list.
- Keep edits small and in the document's own style. Do not change files you were not shown, except new files inside a skill directory.`;
}

/** The next rung after a fix kind, or null at the top of the ladder. */
export function nextRung(kind: FixKind): FixKind | null {
  return FIX_LADDER[FIX_LADDER.indexOf(kind) + 1] ?? null;
}
