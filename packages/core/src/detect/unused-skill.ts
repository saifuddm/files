import type { CatalogIndex, Skill } from "./catalog-index.ts";
import type { FindingDraft } from "./detectors.ts";

/**
 * unused_skill (docs/ARCHITECTURE.md, Detectors), a scope-level detector: a user-authored skill
 * installed for the whole window that no session in its scope touched, while enough sessions ran
 * there to expect a touch. Read-only skills (plugins, synced, Codex system) roll up into one
 * non-applicable finding per source.
 */

export const UNUSED_SKILL_WINDOW_DAYS = 30;
export const UNUSED_SKILL_MIN_SESSIONS = 20;

export interface UnusedSkillInput {
  /** The window (now − 30 days to now), ISO. */
  windowStart: string;
  windowEnd: string;
  /** Sessions that started in the window, by scope (null = global: every session). */
  sessionsInScope(projectId: number | null): number;
  /** Documents touched by a session that started in the window. */
  touchedDocumentIds: ReadonlySet<number>;
  /** When the skill was first known to exist (catalog observation or file birth), ISO; null if unknown. */
  installedAt(skill: Skill): string | null;
}

export function unusedSkillFindings(index: CatalogIndex, input: UnusedSkillInput): FindingDraft[] {
  const findings: FindingDraft[] = [];
  const rollups = new Map<string, { skills: Set<string>; sessions: number }>();
  for (const skill of index.skills) {
    if (!skill.skillMd) continue;
    const installed = input.installedAt(skill);
    if (installed === null || installed > input.windowStart) continue;
    const scopeProjectId = skill.scope === "global" ? null : skill.projectId;
    const sessions = input.sessionsInScope(scopeProjectId);
    if (sessions < UNUSED_SKILL_MIN_SESSIONS) continue;
    if (skill.documents.some((doc) => input.touchedDocumentIds.has(doc.id))) continue;
    if (skill.readOnly) {
      const source = skill.source ?? "read-only skills";
      const rollup = rollups.get(source) ?? { skills: new Set(), sessions };
      rollup.skills.add(skill.name);
      rollups.set(source, rollup);
      continue;
    }
    findings.push({
      detector: "unused_skill",
      sessionId: null,
      scopeProjectId,
      subject: skill.scope === "global" ? skill.dir : (skill.relDir ?? skill.dir),
      title: `Skill ${skill.name} unused in ${sessions} sessions over ${UNUSED_SKILL_WINDOW_DAYS} days`,
      documentId: skill.skillMd.id,
      applicable: true,
      eventIds: [],
      firstTs: input.windowStart,
      lastTs: input.windowEnd,
      data: { skill: skill.name, sessions },
    });
  }
  for (const [source, rollup] of rollups) {
    const members = [...rollup.skills].sort();
    findings.push({
      detector: "unused_skill",
      sessionId: null,
      scopeProjectId: null,
      subject: `plugin:${source}`,
      title: `${source}: ${members.length} skill${members.length === 1 ? "" : "s"} unused in ${rollup.sessions} sessions over ${UNUSED_SKILL_WINDOW_DAYS} days`,
      documentId: null,
      applicable: false,
      eventIds: [],
      firstTs: input.windowStart,
      lastTs: input.windowEnd,
      data: { members, sessions: rollup.sessions },
    });
  }
  return findings;
}
