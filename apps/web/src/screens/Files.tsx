import { useEffect, useState } from "react";
import { ToggleGroup } from "radix-ui";
import { FileKind, type Agent, type FileUsage } from "@tripup/contracts";
import type { Nav, Navigate } from "../App.tsx";
import { AGENT_LABEL, ago, count, FILE_KIND_LABEL, firstToLast, plural } from "../format.ts";
import { useLive, useResource } from "../live.tsx";
import { sweepMascot } from "../Mascot.tsx";
import { useDetectStatus, useScopes, useSettings, useSourcesOn } from "../resources.ts";
import { scopeLabel } from "../Toolbar.tsx";
import { Detail, DetailTitle, Failed, List, ListItem, ListPane, Loading, MonitoringPaused, Notice, Section, SettingsButton } from "../ui.tsx";
import { AgentBar } from "./Usage.tsx";

/** How long typing pauses before the path search runs. */
const SEARCH_DEBOUNCE_MS = 150;

/**
 * Files: every file agents read or edited in a project, most blamed first, then most touched, with
 * the corrections that blamed each (docs/ARCHITECTURE.md, UI). The list shows the core's first
 * 1,000 and says how many there are; the path search covers all of them. Needs a project: in All
 * or Global it offers the projects instead.
 */
export function FilesScreen({ nav, navigate }: { nav: Nav; navigate: Navigate }) {
  const scopes = useScopes();
  const [kind, setKind] = useState<FileKind | null>(null);
  const [query, setQuery] = useState(nav.fileQuery.trim());
  useEffect(() => {
    const timer = setTimeout(() => setQuery(nav.fileQuery.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [nav.fileQuery]);
  const project = nav.scope.startsWith("project:");
  const files = useResource(project ? ["files", nav.scope, kind, query] : null, (client) => client.files(nav.scope, kind ?? undefined, query || undefined), {
    keepPrevious: true,
  });
  const list = files.data?.files ?? [];
  const total = files.data?.total ?? 0;
  const selected = list.find((f) => f.relPath === nav.file) ?? list[0] ?? null;

  useEffect(() => {
    if (selected && selected.relPath !== nav.file) navigate({ file: selected.relPath });
  }, [selected, nav.file, navigate]);

  if (!project) {
    if (scopes.error && !scopes.data) return <Failed error={scopes.error} retry={scopes.refetch} />;
    if (!scopes.data) return <Loading what="projects" />;
    const projects = scopes.data.filter((s) => s.scope.kind === "project");
    if (projects.length === 0) return <NoProjects navigate={navigate} />;
    return (
      <div className="grid h-full content-start gap-2 p-4">
        <Notice>Files are listed per project. Pick one:</Notice>
        <div className="grid max-w-md gap-1">
          {projects.map((p) => (
            <button key={p.key} className="btn justify-between" onClick={() => navigate({ scope: p.key })}>
              <span className="truncate">{p.label}</span>
              <span className="text-[11px] text-muted-fg tabular-nums">{plural(p.sessions, "session")}</span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="grid h-full grid-cols-[300px_minmax(0,1fr)]">
      <ListPane>
        {/* Search and filters stay at the top while the list scrolls. */}
        <div className="hair-b sticky top-0 z-[1] grid gap-1.5 bg-bg px-3 py-2">
          <input
            type="search"
            className="control w-full px-2 py-1"
            placeholder="Search paths in this project"
            aria-label="Search files by path"
            value={nav.fileQuery}
            onChange={(e) => navigate({ fileQuery: e.target.value })}
          />
        <ToggleGroup.Root
          type="single"
          className="flex flex-wrap gap-1"
          aria-label="File kind"
          value={kind ?? "all"}
          // A single toggle group lets the pressed item be turned off; a filter always has one.
          onValueChange={(value) => value && setKind(value === "all" ? null : (value as FileKind))}
        >
          {["all", ...FileKind.options].map((option) => (
            <ToggleGroup.Item
              key={option}
              value={option}
              className="focus-ring rounded-md px-1.5 py-0.5 text-[11px] text-muted-fg hover:text-fg data-[state=on]:bg-selected data-[state=on]:text-fg"
            >
              {option === "all" ? "All" : FILE_KIND_LABEL[option as FileKind]}
            </ToggleGroup.Item>
          ))}
        </ToggleGroup.Root>
          {files.data && list.length > 0 && (
            <span className="text-[11px] text-muted-fg tabular-nums" role="status">
              {total > list.length ? `Showing ${count(list.length)} of ${count(total)} files, most touched first` : plural(total, "file")}
            </span>
          )}
        </div>
        {files.error && !files.data ? (
          <Failed error={files.error} retry={files.refetch} />
        ) : !files.data ? (
          <Loading what="files" />
        ) : list.length === 0 ? (
          <Notice>
            {query
              ? `No ${kind ? `${FILE_KIND_LABEL[kind].toLowerCase()} ` : ""}file path in ${scopeLabel(nav.scope, scopes.data)} contains “${query}”.`
              : `No ${kind ? `${FILE_KIND_LABEL[kind].toLowerCase()} ` : ""}files read or edited by agents in ${scopeLabel(nav.scope, scopes.data)} yet.`}
          </Notice>
        ) : (
          <>
          <List label="Files" value={selected?.relPath} onValueChange={(file) => navigate({ file })}>
          {list.map((file) => (
            <ListItem
              key={file.relPath}
              value={file.relPath}
              title={<span className="font-mono text-[11px] break-all">{file.relPath}</span>}
              meta={
                <>
                  {file.blamed > 0 && <span className="tag text-danger">{plural(file.blamed, "correction")}</span>}
                  <span className="tag">{FILE_KIND_LABEL[file.kind]}</span>
                  <span>
                    {plural(file.reads, "read")}
                    {file.edits > 0 && ` · ${plural(file.edits, "edit")}`}
                  </span>
                  <AgentBar byAgent={file.byAgent} total={file.touches} small />
                </>
              }
            />
          ))}
          </List>
            {total > list.length && <Notice>{count(total - list.length)} less touched files are not listed. Search by path to find them.</Notice>}
          </>
        )}
      </ListPane>
      {selected ? <FileView key={selected.relPath} file={selected} scope={nav.scope} navigate={navigate} /> : <div />}
    </div>
  );
}

/** No project yet: say how one appears (a session in a git repository), whether Tripup is reading, and where sources are set. */
function NoProjects({ navigate }: { navigate: Navigate }) {
  const { sweep } = useLive();
  const sources = useSourcesOn();
  const state = sweepMascot(sweep);
  if (sources === 0) return <MonitoringPaused navigate={navigate} />;
  const reading = state === "reading" || state === "analysing";
  return (
    <Notice mascot={reading ? state : "idle"} action={<SettingsButton navigate={navigate}>Session sources</SettingsButton>}>
      <span role="status">
        <strong className="font-medium text-fg">No projects yet.</strong> Files are listed per project, and a project appears once Tripup reads a session an agent ran
        inside a git repository.{" "}
        {reading
          ? `Reading your sessions now${sweep.total > 0 ? ` (${count(sweep.done)} of ${count(sweep.total)} files)` : ""}.`
          : sweep.lastDoneAt
            ? "The last check found no session in a repository; one shows up here after your agents work in one."
            : ""}
      </span>
    </Notice>
  );
}

export function FileView({ file, scope, navigate }: { file: FileUsage; scope: string; navigate: Navigate }) {
  const agents = (Object.entries(file.byAgent) as Array<[Agent, number]>).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  return (
    <Detail>
      <DetailTitle title={file.relPath} tags={<span className="tag">{FILE_KIND_LABEL[file.kind]}</span>} />
      <div className="grid grid-cols-4 gap-2">
        {[
          ["Reads", count(file.reads)],
          ["Edits", count(file.edits)],
          ["Sessions", count(file.sessions)],
          ["Last touched", ago(file.lastTouched)],
        ].map(([label, value]) => (
          <div key={label} className="ring-hair grid gap-0.5 rounded-lg px-2.5 py-2">
            <span className="text-[11px] text-muted-fg">{label}</span>
            <span className="text-[13px] tabular-nums">{value}</span>
          </div>
        ))}
      </div>

      <p className="m-0 -mt-2 text-[11px] text-pretty text-muted-fg">
        Reads and edits by agents in this project, {firstToLast(file.firstTouched, file.lastTouched)}. Failed reads are left out.
      </p>

      <Section title="Corrections">
        {file.blamed === 0 ? (
          <NoCorrections scope={scope} navigate={navigate} />
        ) : (
          <div className="grid gap-2">
            <p className="m-0 max-w-[64ch] text-xs text-pretty">
              You corrected agents {file.blamed === 1 ? "once" : `${count(file.blamed)} times`} after they read this file, and the mistake traced back to it.
            </p>
            {file.tripupKey && (
              <button className="btn justify-self-start" onClick={() => navigate({ screen: "tripups", tripup: file.tripupKey })}>
                See why and fix it
              </button>
            )}
          </div>
        )}
      </Section>

      <Section title="Touch share by agent">
        <div className="grid gap-2">
          <AgentBar byAgent={file.byAgent} total={file.touches} />
          <div className="flex flex-wrap gap-3 text-[11px] text-muted-fg">
            {agents.map(([agent, n]) => (
              <span key={agent} className="tabular-nums">
                {AGENT_LABEL[agent]} {Math.round((n / Math.max(1, file.touches)) * 100)}% · {count(n)}
              </span>
            ))}
          </div>
        </div>
      </Section>
    </Detail>
  );
}

/**
 * Why no correction blamed this file: none did, or nothing could have, because correction detection
 * is off or waits for its prompt to be reviewed in this project.
 */
function NoCorrections({ scope, navigate }: { scope: string; navigate: Navigate }) {
  const settings = useSettings();
  const detect = useDetectStatus();
  const off = settings.data && settings.data.detect.provider === null;
  const waiting = detect.data?.waiting.includes(scope) ?? false;
  const p = "m-0 max-w-[64ch] text-xs text-pretty text-muted-fg";
  if (!off && !waiting) return <p className={p}>No correction traced a mistake back to this file.</p>;
  return (
    <div className="grid justify-items-start gap-2">
      <p className={p}>
        <strong className="font-medium text-fg">{off ? "Correction detection is off" : "Correction detection waits for your OK in this project"},</strong> so Tripup can't
        tell yet whether this file misled an agent.
      </p>
      <SettingsButton navigate={navigate}>{off ? "Set up correction detection" : "Review in Settings"}</SettingsButton>
    </div>
  );
}
