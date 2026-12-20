import type { CatalogIndex, Skill } from "./catalog-index.ts";
import type { FindingDraft } from "./detectors.ts";

/**
 * unused_skill (docs/ARCHITECTURE.md, Detectors), a scope-level detector: a user-authored skill
 * installed for the whole window that no session in its scope touched, while enough sessions ran
 * there to expect a touch. A scope's unused skills roll up into one finding listing them (each is
 * still fixed on its own, as a member); read-only skills (plugins, synced, Codex system) roll up into
 * one non-applicable finding per source.
 *
 * Manual-only skills (`disable-model-invocation: true`) stay in the roll-up, marked `userOnly`: an
 * agent never loads them on its own, so nothing on the fix ladder helps; only their user can tell
 * whether they are still wanted. A roll-up whose members are all manual-only has no fix (not applicable).
 */

export const UNUSED_SKILL_WINDOW_DAYS = 30;
export const UNUSED_SKILL_MIN_SESSIONS = 20;
/** The subject of a scope's roll-up of its own unused skills. */
export const UNUSED_SKILLS_SUBJECT = "unused-skills";

/** One skill of a roll-up: `member` is its directory (absolute for global skills, project-relative for project skills). */
export interface UnusedSkillMember {
  member: string;
  name: string;
  /** The skill's SKILL.md. */
  documentId: number;
  /** Manual-only: SKILL.md sets `disable-model-invocation: true`, so agents never load it and it has no fix. */
  userOnly: boolean;
}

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
  const own = new Map<number | null, { members: UnusedSkillMember[]; sessions: number }>();
  const plugins = new Map<string, { skills: Set<string>; sessions: number }>();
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
      const rollup = plugins.get(source) ?? { skills: new Set(), sessions };
      rollup.skills.add(skill.name);
      plugins.set(source, rollup);
      continue;
    }
    const rollup = own.get(scopeProjectId) ?? { members: [], sessions };
    rollup.members.push({ member: skill.scope === "global" ? skill.dir : (skill.relDir ?? skill.dir), name: skill.name, documentId: skill.skillMd.id, userOnly: skill.userOnly });
    own.set(scopeProjectId, rollup);
  }
  const days = `${UNUSED_SKILL_WINDOW_DAYS} days`;
  for (const [scopeProjectId, rollup] of own) {
    const skills = rollup.members.sort((a, b) => a.member.localeCompare(b.member));
    const manual = skills.filter((s) => s.userOnly).length;
    const manualNote = manual === 0 ? "" : skills.length === 1 ? " (manual-only)" : ` (${manual} manual-only)`;
    findings.push({
      detector: "unused_skill",
      sessionId: null,
      scopeProjectId,
      subject: UNUSED_SKILLS_SUBJECT,
      title:
        skills.length === 1
          ? `Skill ${skills[0]!.name} unused in ${rollup.sessions} sessions over ${days}${manualNote}`
          : `${skills.length} skills unused in ${rollup.sessions} sessions over ${days}${manualNote}`,
      documentId: null,
      // Nothing to fix when every member is manual-only.
      applicable: manual < skills.length,
      eventIds: [],
      firstTs: input.windowStart,
      lastTs: input.windowEnd,
      data: { members: skills.map((s) => s.member), skills, sessions: rollup.sessions },
    });
  }
  for (const [source, rollup] of plugins) {
    const members = [...rollup.skills].sort();
    findings.push({
      detector: "unused_skill",
      sessionId: null,
      scopeProjectId: null,
      subject: `plugin:${source}`,
      title: `${source}: ${members.length} skill${members.length === 1 ? "" : "s"} unused in ${rollup.sessions} sessions over ${days}`,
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
