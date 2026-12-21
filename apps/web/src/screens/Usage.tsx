import { useEffect, useMemo } from "react";
import { documentLabel, type Agent, type DocumentUsage } from "@tripup/contracts";
import type { Nav, Navigate } from "../App.tsx";
import { AGENT_LABEL, ago, ALL_SCOPE, apiScope, count, firstToLast, plural, scopeTag } from "../format.ts";
import { useResource } from "../live.tsx";
import { useScopes } from "../resources.ts";
import { scopeLabel } from "../Toolbar.tsx";
import { Detail, DetailTitle, Failed, List, ListItem, ListPane, Loading, Notice, Section } from "../ui.tsx";

/** Untouched documents listed below the touched ones; the rest are counted. */
const UNTOUCHED_SHOWN = 50;

const AGENT_COLOR: Record<Agent, string> = { claude: "var(--tripped)", codex: "var(--accent)", antigravity: "var(--success)" };

export function UsageScreen({ nav, navigate }: { nav: Nav; navigate: Navigate }) {
  const scopes = useScopes();
  const usage = useResource(["usage", nav.scope], (client) => client.usage(apiScope(nav.scope)));
  const sorted = useMemo(
    () => [...(usage.data ?? [])].sort((a, b) => b.touches - a.touches || b.reads - a.reads || a.document.relPath.localeCompare(b.document.relPath)),
    [usage.data],
  );
  const touched = sorted.filter((d) => d.touches > 0);
  const untouched = sorted.filter((d) => d.touches === 0);
  const shown = [...touched, ...untouched.slice(0, UNTOUCHED_SHOWN)];
  const selected = sorted.find((d) => d.document.id === nav.document) ?? shown[0] ?? null;

  useEffect(() => {
    if (selected && selected.document.id !== nav.document) navigate({ document: selected.document.id });
  }, [selected, nav.document, navigate]);

  return (
    <div className="grid h-full grid-cols-[300px_minmax(0,1fr)]">
      <ListPane>
        {usage.error && !usage.data ? (
          <Failed error={usage.error} retry={usage.refetch} />
        ) : !usage.data ? (
          <Loading what="skills and docs" />
        ) : sorted.length === 0 ? (
          <Notice>No skills or instruction files found for {scopeLabel(nav.scope, scopes.data)}.</Notice>
        ) : (
          <>
            <List label="Documents" value={selected ? String(selected.document.id) : undefined} onValueChange={(id) => navigate({ document: Number(id) })}>
            {shown.map((usage) => (
              <ListItem
                key={usage.document.id}
                value={String(usage.document.id)}
                title={<span className="font-mono text-[11px] break-all">{documentLabel(usage.document)}</span>}
                meta={
                  usage.touches > 0 ? (
                    <>
                      {nav.scope === ALL_SCOPE && usage.document.scope.kind === "project" && <span className="tag">{scopeTag(usage.document.scope, scopes.data)}</span>}
                      <span>
                        {plural(usage.touches, "touch", "touches")} · {plural(usage.sessions, "session")}
                      </span>
                      <AgentBar byAgent={usage.byAgent} total={usage.touches} small />
                    </>
                  ) : (
                    <span>Never touched</span>
                  )
                }
              />
            ))}
            </List>
            {untouched.length > UNTOUCHED_SHOWN && <Notice>and {count(untouched.length - UNTOUCHED_SHOWN)} more never touched</Notice>}
          </>
        )}
      </ListPane>
      {selected ? <UsageView key={selected.document.id} usage={selected} /> : <div />}
    </div>
  );
}

export function AgentBar({ byAgent, total, small = false }: { byAgent: DocumentUsage["byAgent"]; total: number; small?: boolean }) {
  const entries = (Object.entries(byAgent) as Array<[Agent, number]>).filter(([, n]) => n > 0);
  return (
    <span data-grow={small ? undefined : true} className={`flex origin-left overflow-hidden rounded-sm bg-grid ${small ? "h-1.5 w-12" : "h-2 w-full"}`} aria-hidden={small}>
      {entries.map(([agent, n]) => (
        <span key={agent} className="block h-full" style={{ width: `${(n / Math.max(1, total)) * 100}%`, background: AGENT_COLOR[agent] }} title={`${AGENT_LABEL[agent]}: ${n}`} />
      ))}
    </span>
  );
}

export function UsageView({ usage }: { usage: DocumentUsage }) {
  const scopes = useScopes();
  const { document } = usage;
  const agents = (Object.entries(usage.byAgent) as Array<[Agent, number]>).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const most = Math.max(1, ...usage.sections.map((s) => s.reads));
  return (
    <Detail>
      <DetailTitle
        title={documentLabel(document)}
        tags={
          <>
            <span className="tag">{scopeTag(document.scope, scopes.data)}</span>
            <span className="tag">{document.kind === "instructions" ? "Instructions" : document.skillName ? `Skill: ${document.skillName}` : "Skill file"}</span>
            {document.readOnly && <span className="tag">Read-only</span>}
          </>
        }
      />
      <div className="grid grid-cols-4 gap-2">
        {[
          ["Touches", count(usage.touches)],
          ["Reads", count(usage.reads)],
          ["Sessions", count(usage.sessions)],
          ["Last touched", usage.lastTouched ? ago(usage.lastTouched) : "Never"],
        ].map(([label, value]) => (
          <div key={label} className="ring-hair grid gap-0.5 rounded-lg px-2.5 py-2">
            <span className="text-[11px] text-muted-fg">{label}</span>
            <span className="text-[13px] tabular-nums">{value}</span>
          </div>
        ))}
      </div>
      {usage.firstTouched && usage.lastTouched && (
        <p className="m-0 -mt-2 text-[11px] text-pretty text-muted-fg">
          Touches are reads, edits, searches, skill loads, and commands naming this file, by sessions in any project, {firstToLast(usage.firstTouched, usage.lastTouched)}
          ; sessions are the ones with any touch. Reads leave out failed reads, as Files does.
        </p>
      )}

      <Section title="Touch share by agent">
        {agents.length === 0 ? (
          <p className="m-0 text-xs text-muted-fg">No agent has loaded, read, or run anything in this file.</p>
        ) : (
          <div className="grid gap-2">
            <AgentBar byAgent={usage.byAgent} total={usage.touches} />
            <div className="flex flex-wrap gap-3 text-[11px] text-muted-fg">
              {agents.map(([agent, n]) => (
                <span key={agent} className="flex items-center gap-1 tabular-nums">
                  <i className="block size-2.5 rounded-sm" style={{ background: AGENT_COLOR[agent] }} />
                  {AGENT_LABEL[agent]} {Math.round((n / Math.max(1, usage.touches)) * 100)}% · {count(n)}
                </span>
              ))}
            </div>
          </div>
        )}
      </Section>

      {usage.sections.length > 0 && (
        <Section title="Reads by section">
          <ReadMappingNote usage={usage} />
          <div className="grid gap-px">
            {usage.sections.map((section) => (
              <div key={section.idx} className="grid grid-cols-[minmax(0,1fr)_140px_36px_64px] items-center gap-2.5 py-0.5 text-xs">
                <span className="truncate" style={{ paddingLeft: (section.level - 1) * 10 }} title={section.title}>
                  {section.title}
                </span>
                <span className="h-3 rounded-sm bg-grid">
                  <span
                    data-grow
                    className="block h-full origin-left rounded-sm bg-accent"
                    style={{ width: section.reads === 0 ? 0 : `${Math.max(4, (section.reads / most) * 100)}%`, opacity: 0.35 + 0.65 * (section.reads / most) }}
                  />
                </span>
                <span className="text-right text-[11px] text-muted-fg tabular-nums">{section.reads}</span>
                <span className="text-right text-[11px] text-muted-fg tabular-nums">
                  L{section.startLine}–{section.endLine}
                </span>
              </div>
            ))}
          </div>
        </Section>
      )}
    </Detail>
  );
}

/**
 * Why the sections' reads can differ from the document's: which reads are on them (a read spans
 * every section it overlaps), which are left out and why, and which are assumed to be of this version.
 */
function ReadMappingNote({ usage }: { usage: DocumentUsage }) {
  const { mapped, assumed, changedSince, rangeUnknown } = usage.readMapping;
  if (usage.reads === 0) return null;
  const parts = [
    changedSince > 0 && `${count(changedSince)} not mapped (file changed since)`,
    rangeUnknown > 0 && `${count(rangeUnknown)} not mapped (line range unknown)`,
  ].filter(Boolean);
  return (
    <p className="m-0 mb-2 text-[11px] text-muted-fg text-pretty" data-testid="read-mapping">
      {mapped === usage.reads ? `All ${plural(usage.reads, "read")} mapped to this version's sections` : `${count(mapped)} of ${plural(usage.reads, "read")} mapped to this version's sections`}
      {parts.length > 0 && `; ${parts.join(", ")}`}.
      {assumed > 0 && ` ${count(assumed)} ${assumed === 1 ? "was" : "were"} read before Tripup first saw the file and ${assumed === 1 ? "is" : "are"} assumed to be of this version, as no change has been observed since.`}
    </p>
  );
}
