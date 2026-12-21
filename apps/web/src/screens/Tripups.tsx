import { useEffect, useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Collapsible, RadioGroup } from "radix-ui";
import { Agent, fixableMembers, unusedSkillGroups, type Tripup, type TripupDetail } from "@tripup/contracts";
import type { Nav, Navigate } from "../App.tsx";
import { AGENT_LABEL, agentsLabel, ALL_SCOPE, count, day, DETECTOR_LABEL, FILE_KIND_LABEL, plural, PROVIDER_LABEL, scopeTag, tildify } from "../format.ts";
import { useLive, useResource } from "../live.tsx";
import { useDetectStatus, useScopes, useSettings, useSourcesOn, useTripups } from "../resources.ts";
import { scopeLabel } from "../Toolbar.tsx";
import { sweepMascot } from "../Mascot.tsx";
import { Detail, DetailTitle, Failed, List, ListItem, ListPane, Loading, MonitoringPaused, Notice, Section, SettingsButton } from "../ui.tsx";
import { FixPanel } from "./FixPanel.tsx";

/** Fixable trip-ups first, then by sessions, findings, and recency. */
export const sortTripups = (tripups: readonly Tripup[]) =>
  [...tripups].sort((a, b) => Number(b.applicable) - Number(a.applicable) || b.sessions - a.sessions || b.findings - a.findings || b.lastSeen.localeCompare(a.lastSeen));

/** Unused skills from plugins and synced sources: read-only, so nothing to fix here; grouped at the bottom. */
const isReadOnlyRollup = (tripup: Tripup) => tripup.detector === "unused_skill" && tripup.noFixReason === "read_only";

const NO_FIX_TAG = { read_only: "Read-only", manual_only: "Manual-only", not_found: "File not found" } as const;

export function TripupsScreen({ nav, navigate }: { nav: Nav; navigate: Navigate }) {
  const scopes = useScopes();
  const list = useTripups(nav.scope);
  const sorted = useMemo(() => sortTripups(list.data ?? []), [list.data]);
  const items = sorted.filter((t) => !isReadOnlyRollup(t));
  const plugins = sorted.filter(isReadOnlyRollup);
  const selectedPlugin = plugins.some((t) => t.key === nav.tripup);
  // Opens when a plugin roll-up is selected from elsewhere (⌘K); the user can still close it, and the detail stays.
  const [pluginsOpen, setPluginsOpen] = useState(selectedPlugin);
  useEffect(() => {
    if (selectedPlugin) setPluginsOpen(true);
  }, [selectedPlugin, nav.tripup]);
  const selected = sorted.find((t) => t.key === nav.tripup) ?? items[0] ?? plugins[0] ?? null;

  useEffect(() => {
    if (selected && selected.key !== nav.tripup) navigate({ tripup: selected.key });
  }, [selected, nav.tripup, navigate]);

  const row = (tripup: Tripup) => (
    <ListItem
      key={tripup.key}
      value={tripup.key}
      title={tripup.title}
      meta={
        <>
          <span className="tag">{DETECTOR_LABEL[tripup.detector]}</span>
          {tripup.fileKind && <span className="tag">{FILE_KIND_LABEL[tripup.fileKind]}</span>}
          {nav.scope === ALL_SCOPE && <span className="tag">{scopeTag(tripup.scope, scopes.data)}</span>}
          {tripup.sessions > 0 && (
            <span>
              {agentsLabel(tripup.agents)} · {tripup.sessions}×
            </span>
          )}
          {tripup.noFixReason && <span className="tag">{NO_FIX_TAG[tripup.noFixReason]}</span>}
        </>
      }
    />
  );

  const select = (key: string) => navigate({ tripup: key });

  return (
    <div className="grid h-full grid-cols-[300px_minmax(0,1fr)]">
      <ListPane>
        <DetectWaiting scope={nav.scope} navigate={navigate} />
        {list.error && !list.data ? (
          <Failed error={list.error} retry={list.refetch} />
        ) : !list.data ? (
          <Loading what="trip-ups" />
        ) : sorted.length === 0 ? (
          <EmptyTripups scope={scopeLabel(nav.scope, scopes.data)} navigate={navigate} />
        ) : (
          <>
            <List label="Trip-ups" value={selected?.key} onValueChange={select}>
              {items.map(row)}
            </List>
            {plugins.length > 0 && (
              <Collapsible.Root open={pluginsOpen} onOpenChange={setPluginsOpen}>
                <Collapsible.Trigger className="group focus-ring hair-t flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs hover:bg-muted">
                  <ChevronDown size={12} className="-rotate-90 text-muted-fg group-data-[state=open]:rotate-0" />
                  Plugin skills you never use (read-only){" "}
                  <span className="text-muted-fg tabular-nums">· {plugins.length}</span>
                </Collapsible.Trigger>
                <Collapsible.Content>
                  <List label="Plugin skills you never use" value={selected?.key} onValueChange={select}>
                    {plugins.map(row)}
                  </List>
                </Collapsible.Content>
              </Collapsible.Root>
            )}
          </>
        )}
      </ListPane>
      {selected ? <TripupDetailPane key={selected.key} tripupKey={selected.key} nav={nav} navigate={navigate} /> : <AboutTripup navigate={navigate} />}
    </div>
  );
}

/**
 * The detail pane while there is no trip-up to show (the first scan, or none found): what Tripup
 * reads, what stays on this Mac, when a provider gets anything, and how to pause.
 */
function AboutTripup({ navigate }: { navigate: Navigate }) {
  const settings = useSettings();
  const detect = useDetectStatus();
  const sources = settings.data ? Agent.options.filter((agent) => settings.data.sources[agent]) : [];
  const provider = settings.data?.detect.provider ?? null;
  const p = "m-0 max-w-[64ch] text-xs text-pretty";
  return (
    <Detail>
      <h2 className="m-0 text-[13px] font-medium">What Tripup reads, and what stays on this Mac</h2>
      <Section title="Stays on this Mac">
        <p className={p}>
          {sources.length > 0
            ? `Tripup reads the session history ${new Intl.ListFormat("en", { type: "conjunction" }).format(sources.map((agent) => AGENT_LABEL[agent]))} keep${sources.length === 1 ? "s" : ""} on this Mac`
            : "Tripup reads the session history your agents keep on this Mac"}{" "}
          and keeps what it finds in its own database here. Reading sessions and finding trip-ups sends nothing anywhere.
        </p>
      </Section>
      <Section title="When a provider gets data">
        <ul className={`${p} grid list-disc gap-1.5 pl-4`}>
          <li>
            <span className="text-fg">Writing a fix</span>, only when you ask for one. You see the exact prompt (the trip-up's
            evidence and the text of the files it would change) the first time in each project, and nothing is sent until you send it.
          </li>
          <li>
            <span className="text-fg">Finding corrections</span>{" "}
            {provider === null
              ? "is off, so none of your messages are sent."
              : detect.data?.local
                ? `runs ${PROVIDER_LABEL[provider]} on this Mac, so your messages stay here.`
                : `sends ${PROVIDER_LABEL[provider]} the messages that look like corrections, only in projects where you reviewed a sample prompt first.`}
          </li>
        </ul>
      </Section>
      <Section title="Pausing">
        <div className="grid justify-items-start gap-2">
          <p className={`${p} text-muted-fg`}>
            {settings.data && sources.length === 0
              ? "Monitoring is paused: every session source is off, so Tripup reads no new sessions."
              : "Turn off every session source in Settings and Tripup reads no new sessions."}
          </p>
          <SettingsButton navigate={navigate}>Session sources and providers</SettingsButton>
        </div>
      </Section>
    </Detail>
  );
}

/** Says when repeated corrections are not being detected here because the detect prompt waits for review. */
function DetectWaiting({ scope, navigate }: { scope: string; navigate: Navigate }) {
  const status = useDetectStatus();
  const waiting = status.data?.waiting ?? [];
  const here = scope.startsWith("project:") ? (waiting.includes(scope) ? 1 : 0) : scope === ALL_SCOPE ? waiting.length : 0;
  if (here === 0) return null;
  return (
    <Notice action={<SettingsButton navigate={navigate}>Review in Settings</SettingsButton>}>
      Repeated corrections aren't detected {scope.startsWith("project:") ? "in this project" : `in ${plural(here, "project")}`} until you review the prompt your detect
      provider would receive.
    </Notice>
  );
}

function EmptyTripups({ scope, navigate }: { scope: string; navigate: Navigate }) {
  const { sweep } = useLive();
  const sources = useSourcesOn();
  const state = sweepMascot(sweep);
  if (sources === 0) return <MonitoringPaused navigate={navigate} />;
  if (state === "reading" || state === "analysing") {
    return (
      <Notice mascot={state}>
        <span role="status">
          {state === "analysing"
            ? "Looking for trip-ups in what was read."
            : `Reading your sessions${sweep.total > 0 ? ` (${count(sweep.done)} of ${count(sweep.total)} files)` : ""}.`}{" "}
          Trip-ups show up here as soon as they are found.
        </span>
      </Notice>
    );
  }
  // Trip celebrates only a check that finished; before the first one there is nothing to celebrate.
  return (
    <Notice mascot={sweep.lastDoneAt !== null ? "happy" : "idle"}>
      No trip-ups in {scope}. Tripup checks every session once it has been idle for 30 minutes, so new trip-ups show up here as your agents work.
    </Notice>
  );
}

function TripupDetailPane({ tripupKey, nav, navigate }: { tripupKey: string; nav: Nav; navigate: Navigate }) {
  const detail = useResource(["tripup", tripupKey], (client) => client.tripup(tripupKey));
  if (detail.error && !detail.data) return <Failed error={detail.error} retry={detail.refetch} />;
  if (!detail.data) return <Loading what="the trip-up" />;
  return <TripupView tripup={detail.data} nav={nav} navigate={navigate} />;
}

export function TripupView({ tripup, nav, navigate }: { tripup: TripupDetail; nav: Nav; navigate: Navigate }) {
  const scopes = useScopes();
  const projects = tripup.scope.kind === "global" ? tripup.projects.filter((p) => p.sessions > 0) : [];
  const most = Math.max(1, ...projects.map((p) => p.sessions));
  const escalateFrom = nav.escalate?.key === tripup.key ? nav.escalate.from : null;
  // A roll-up fixed per member: escalation continues the failed fix's member, otherwise the first one agents can load.
  const escalated = useResource(escalateFrom !== null && tripup.fixPerMember ? ["fix", escalateFrom] : null, (client) => client.fix(escalateFrom!));
  const [picked, setMember] = useState<string | null>(null);
  const member = picked ?? escalated.data?.member ?? fixableMembers(tripup)[0] ?? null;
  const groups = unusedSkillGroups(tripup);
  // A roll-up fixed one skill at a time: the fix sits right under the skill picked, above the skills it can't fix.
  const picker = (group: (typeof groups)[number]) => group.fixable && tripup.fixPerMember;
  const fixPanel = (
    <FixPanel
      key={member ?? ""}
      tripup={tripup}
      member={tripup.fixPerMember ? member : null}
      escalateFrom={escalateFrom}
      // Keep the escalated member once escalation clears (its member resource goes away with it).
      onEscalationDone={() => {
        setMember(member);
        navigate({ escalate: null });
      }}
      navigate={navigate}
    />
  );
  const groupSection = (group: (typeof groups)[number]) =>
    picker(group) ? (
      <Section key={group.label} title={`${group.heading} · each is fixed on its own`}>
        <RadioGroup.Root
          className="ring-hair grid max-h-48 overflow-y-auto rounded-md"
          aria-label="Skill to fix"
          orientation="vertical"
          value={member ?? ""}
          onValueChange={setMember}
        >
          {group.members.map((m, i) => (
            <RadioGroup.Item
              key={m}
              value={m}
              className={`focus-ring px-2.5 py-1 text-left font-mono text-[11px] hover:bg-muted data-[state=checked]:bg-selected ${i > 0 ? "hair-t" : ""}`}
            >
              {tildify(m)}
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
      </Section>
    ) : (
      <Section key={group.label} title={group.heading}>
        <ul className="box m-0 grid max-h-40 list-none gap-0 overflow-y-auto">
          {group.members.map((m) => (
            <li key={m}>{tildify(m)}</li>
          ))}
        </ul>
      </Section>
    );
  return (
    <Detail>
      <DetailTitle
        title={tripup.title}
        tags={
          <>
            <span className="tag">{DETECTOR_LABEL[tripup.detector]}</span>
            {tripup.fileKind && <span className="tag">{FILE_KIND_LABEL[tripup.fileKind]}</span>}
            <span className="tag">{scopeTag(tripup.scope, scopes.data)}</span>
            {tripup.agents.length > 0 && <span className="tag">{agentsLabel(tripup.agents)}</span>}
            {tripup.sessions > 0 && <span className="tag">{plural(tripup.sessions, "session")}</span>}
            <span className="tag">{tripup.firstSeen.slice(0, 10) === tripup.lastSeen.slice(0, 10) ? day(tripup.lastSeen) : `${day(tripup.firstSeen)} – ${day(tripup.lastSeen)}`}</span>
          </>
        }
      />

      <Section
        title={
          <>
            What the agent had
            {(tripup.document || tripup.fileKind) && (
              <>
                {" · "}
                <span className="selectable font-mono text-[11px]">{tripup.document ? tildify(tripup.document.path) : tildify(tripup.subject)}</span>
              </>
            )}
          </>
        }
      >
        {tripup.ruleLoadedIn.length > 0 ? (
          <div className="box grid gap-1">
            {tripup.ruleLoadedIn.map((rule) => (
              <div key={`${rule.documentId}:${rule.line}`}>
                <span className="text-muted-fg">
                  {tildify(rule.path)}:{rule.line}
                </span>
                {"  "}
                <mark className="rounded-sm bg-[color-mix(in_srgb,var(--warning)_22%,transparent)] text-fg">{rule.text}</mark>
              </div>
            ))}
          </div>
        ) : (
          <p className="m-0 max-w-[64ch] text-xs text-pretty">{tripup.explanation}</p>
        )}
        {tripup.ruleLoadedIn.length > 0 && <p className="mt-2 mb-0 max-w-[64ch] text-xs text-pretty text-muted-fg">Rule loaded, then broken. {tripup.explanation}</p>}
      </Section>

      {tripup.members.length > 0 && groups.length === 0 && (
        <Section title={tripup.detector === "missing_file" ? `Missing paths (${tripup.members.length})` : `Skills with no touch (${tripup.members.length})`}>
          <ul className="box m-0 grid max-h-40 list-none gap-0 overflow-y-auto">
            {tripup.members.map((member) => (
              <li key={member}>{tildify(member)}</li>
            ))}
          </ul>
        </Section>
      )}
      {groups.filter(picker).map(groupSection)}
      {tripup.fixPerMember && fixPanel}
      {groups.filter((group) => !picker(group)).map(groupSection)}

      {projects.length > 0 && (
        <Section title="Where it happens">
          <div className="grid gap-[5px]">
            {projects.map((project) => (
              <div key={project.projectId ?? "none"} className="grid grid-cols-[minmax(0,160px)_minmax(0,1fr)_32px] items-center gap-2.5 text-xs">
                <span className="truncate font-mono text-[11px]">{project.name ?? "No project"}</span>
                <span className="h-2 overflow-hidden rounded-sm bg-grid">
                  <span data-grow className="block h-full origin-left bg-accent" style={{ width: `${(project.sessions / most) * 100}%` }} />
                </span>
                <span className="text-right text-muted-fg tabular-nums">{project.sessions}</span>
              </div>
            ))}
          </div>
        </Section>
      )}

      {tripup.blames.length > 0 && <Blames tripup={tripup} />}

      {tripup.evidence.length > 0 && tripup.detector !== "misled_by_file" && (
        <Section title="What happened">
          <div>
            {tripup.evidence.map((item, i) => (
              <div key={item.eventId} className={`grid grid-cols-[52px_76px_minmax(0,1fr)] items-baseline gap-2 py-1.5 text-xs ${i > 0 ? "hair-t" : ""}`}>
                <span className="text-[11px] text-muted-fg tabular-nums">{day(item.ts)}</span>
                <span className="text-[11px] text-muted-fg">{AGENT_LABEL[item.agent]}</span>
                <span className="grid min-w-0 gap-0.5">
                  <span className="selectable line-clamp-3 font-mono text-[11px] break-words whitespace-pre-wrap">{item.action}</span>
                  {item.excerpt && <span className="selectable line-clamp-2 font-mono text-[11px] break-words text-muted-fg">{item.excerpt}</span>}
                </span>
              </div>
            ))}
          </div>
        </Section>
      )}

      {!tripup.fixPerMember && fixPanel}
    </Detail>
  );
}

/** The corrections that blamed a file: what you wrote, the text in the file that misled the agent, and the rule. */
function Blames({ tripup }: { tripup: TripupDetail }) {
  const file = tripup.detector === "misled_by_file";
  return (
    <Section title={file ? `Why you corrected the agent (${tripup.blames.length})` : `Files that misled the agent (${tripup.blames.length})`}>
      <div>
        {tripup.blames.map((blame, i) => (
          <div key={`${blame.sessionId}:${blame.ts}:${i}`} className={`grid grid-cols-[52px_76px_minmax(0,1fr)] items-baseline gap-2 py-2 text-xs ${i > 0 ? "hair-t" : ""}`}>
            <span className="text-[11px] text-muted-fg tabular-nums">{day(blame.ts)}</span>
            <span className="text-[11px] text-muted-fg">{AGENT_LABEL[blame.agent]}</span>
            <span className="grid min-w-0 gap-1">
              <span className="selectable line-clamp-3 text-pretty">“{blame.message}”</span>
              {!file && <span className="font-mono text-[11px] text-muted-fg">{tildify(blame.file)}</span>}
              {blame.quote && (
                <span className="selectable font-mono text-[11px] break-words">
                  <span className="text-muted-fg">{blame.linesRead === "loaded" ? "loaded at start: " : blame.linesRead ? `read lines ${blame.linesRead}: ` : "read: "}</span>
                  <mark className="rounded-sm bg-[color-mix(in_srgb,var(--warning)_22%,transparent)] text-fg">{blame.quote}</mark>
                </span>
              )}
              {blame.why && <span className="text-muted-fg text-pretty">{blame.why}</span>}
              <span className="text-[11px] text-muted-fg">Rule: {blame.rule}</span>
            </span>
          </div>
        ))}
      </div>
    </Section>
  );
}
