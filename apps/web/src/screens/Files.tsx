import { useEffect, useState } from "react";
import { ToggleGroup } from "radix-ui";
import { FileKind, type Agent, type FileUsage } from "@tripup/contracts";
import type { Nav, Navigate } from "../App.tsx";
import { AGENT_LABEL, ago, count, FILE_KIND_LABEL, plural } from "../format.ts";
import { useResource } from "../live.tsx";
import { useScopes } from "../resources.ts";
import { scopeLabel } from "../Toolbar.tsx";
import { Detail, DetailTitle, Failed, List, ListItem, ListPane, Loading, Notice, Section } from "../ui.tsx";
import { AgentBar } from "./Usage.tsx";

/**
 * Files: every file agents read or edited in a project, most blamed first, then most touched, with
 * the corrections that blamed each (docs/ARCHITECTURE.md, UI). Needs a project: in All or Global
 * it offers the projects instead.
 */
export function FilesScreen({ nav, navigate }: { nav: Nav; navigate: Navigate }) {
  const scopes = useScopes();
  const [kind, setKind] = useState<FileKind | null>(null);
  const project = nav.scope.startsWith("project:");
  const files = useResource(project ? ["files", nav.scope, kind] : null, (client) => client.files(nav.scope, kind ?? undefined));
  const list = files.data ?? [];
  const selected = list.find((f) => f.relPath === nav.file) ?? list[0] ?? null;

  useEffect(() => {
    if (selected && selected.relPath !== nav.file) navigate({ file: selected.relPath });
  }, [selected, nav.file, navigate]);

  if (!project) {
    const projects = (scopes.data ?? []).filter((s) => s.scope.kind === "project");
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
        <ToggleGroup.Root
          type="single"
          className="hair-b flex flex-wrap gap-1 px-3 py-2"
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
        {files.error && !files.data ? (
          <Failed error={files.error} retry={files.refetch} />
        ) : !files.data ? (
          <Loading what="files" />
        ) : list.length === 0 ? (
          <Notice>
            No {kind ? `${FILE_KIND_LABEL[kind].toLowerCase()} ` : ""}files read or edited by agents in {scopeLabel(nav.scope, scopes.data)} yet.
          </Notice>
        ) : (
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
        )}
      </ListPane>
      {selected ? <FileView key={selected.relPath} file={selected} navigate={navigate} /> : <div />}
    </div>
  );
}

export function FileView({ file, navigate }: { file: FileUsage; navigate: Navigate }) {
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

      <Section title="Corrections">
        {file.blamed === 0 ? (
          <p className="m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">No correction traced a mistake back to this file.</p>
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
