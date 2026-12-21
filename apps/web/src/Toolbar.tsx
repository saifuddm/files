import { Check, ChevronDown, Folder, Globe, Search } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import type { ScopeSummary } from "@tripup/contracts";
import type { Nav, Navigate } from "./App.tsx";
import { ago, ALL_SCOPE, count, plural, PROVIDER_LABEL } from "./format.ts";
import { useLive } from "./live.tsx";
import { useModels, useProviders, useScopes, useSettings, useSourcesOn } from "./resources.ts";
import { Mascot, sweepMascot } from "./Mascot.tsx";
import { Dot } from "./ui.tsx";

export const ALL_SCOPE_LABEL = "All projects and global skills";
export const GLOBAL_SCOPE_LABEL = "Global skills";

export function scopeLabel(key: string, scopes: readonly ScopeSummary[] | undefined): string {
  if (key === ALL_SCOPE) return ALL_SCOPE_LABEL;
  if (key === "global") return GLOBAL_SCOPE_LABEL;
  return scopes?.find((scope) => scope.key === key)?.label ?? "…";
}

export function Toolbar({ nav, navigate, desktop, onOpenCommands }: { nav: Nav; navigate: Navigate; desktop: boolean; onOpenCommands: () => void }) {
  const scopes = useScopes();
  const projects = scopes.data?.filter((scope) => scope.scope.kind === "project") ?? [];
  const global = scopes.data?.find((scope) => scope.key === "global");
  const option = (scope: ScopeSummary | undefined, key: string, label: string, sub: string) => (
    <DropdownMenu.RadioItem
      key={key}
      value={key}
      className="grid cursor-default grid-cols-[minmax(0,1fr)_auto_14px] items-baseline gap-2 rounded-md px-2 py-1.5 text-left outline-none data-highlighted:bg-muted"
      title={scope?.root ?? undefined}
    >
      <span className="truncate text-xs">{label}</span>
      <span className="text-[11px] text-muted-fg tabular-nums">{sub}</span>
      <DropdownMenu.ItemIndicator>
        <Check size={12} />
      </DropdownMenu.ItemIndicator>
    </DropdownMenu.RadioItem>
  );

  return (
    <header className={`drag hair-b relative flex h-[38px] items-center gap-2.5 bg-card pr-3 ${desktop ? "pl-[78px]" : "pl-3"}`}>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger className="no-drag btn min-w-0 !px-2" aria-label="Scope">
          {nav.scope === "global" || nav.scope === ALL_SCOPE ? <Globe size={13} /> : <Folder size={13} />}
          <span className="truncate">{scopeLabel(nav.scope, scopes.data)}</span>
          <ChevronDown size={12} className="text-muted-fg" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="start"
            sideOffset={4}
            aria-label="Scope"
            className="ring-hair z-10 max-h-[70vh] w-[320px] overflow-y-auto rounded-lg bg-bg p-1.5 shadow-[0_8px_24px_-6px_rgb(0_0_0/0.25)]"
          >
            <DropdownMenu.RadioGroup value={nav.scope} onValueChange={(scope) => navigate({ scope })}>
              {option(undefined, ALL_SCOPE, ALL_SCOPE_LABEL, scopes.data ? plural(scopes.data.reduce((sum, s) => sum + s.tripups, 0), "trip-up") : "")}
              {option(global, "global", GLOBAL_SCOPE_LABEL, global ? plural(global.tripups, "trip-up") : "")}
              <DropdownMenu.Label className="px-2 pt-1.5 pb-0.5 text-[11px] text-muted-fg">One project</DropdownMenu.Label>
              {projects.map((scope) => option(scope, scope.key, scope.label, plural(scope.sessions, "session")))}
            </DropdownMenu.RadioGroup>
            {scopes.data && projects.length === 0 && <div className="px-2 py-1.5 text-xs text-muted-fg">No projects yet</div>}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <button className="no-drag btn btn-plain mx-auto min-w-[220px] justify-between bg-muted! text-muted-fg" onClick={onOpenCommands}>
        <span className="flex items-center gap-1.5">
          <Search size={12} />
          Search and commands
        </span>
        <kbd className="font-sans text-[11px]">⌘K</kbd>
      </button>
      <ScanStatus projects={scopes.data ? projects.length : null} scope={nav.scope === ALL_SCOPE ? null : scopeLabel(nav.scope, scopes.data)} navigate={navigate} />
      <FixModelButton onClick={() => navigate({ screen: "settings" })} />
    </header>
  );
}

/**
 * What Tripup is doing: reading, looking for trip-ups, failed, paused (every session source off,
 * which links to Settings), or watching.
 */
function ScanStatus({ projects, scope, navigate }: { projects: number | null; scope: string | null; navigate: Navigate }) {
  const { sweep } = useLive();
  const agents = useSourcesOn();
  const state = sweepMascot(sweep);
  if (agents === 0 && state !== "tripped") {
    return (
      <button className="no-drag btn btn-plain gap-1 text-[11px] text-warning" onClick={() => navigate({ screen: "settings" })} title="Every session source is off. Choose sources in Settings.">
        <Mascot state="idle" size={30} className="-my-2" />
        <span role="status">Monitoring paused</span>
      </button>
    );
  }
  const text =
    state === "reading"
      ? sweep.total > 0
        ? `Reading sessions · ${count(sweep.done)} of ${count(sweep.total)} files`
        : "Reading sessions…"
      : state === "analysing"
        ? "Looking for trip-ups…"
        : state === "tripped"
          ? "Last scan failed"
          : agents === null || projects === null
            ? ""
            : scope
              ? `Watching ${scope} · ${plural(agents, "agent")}`
              : projects === 0
                ? `Watching ${plural(agents, "agent")} · no projects yet`
                : `Watching ${plural(agents, "agent")} in ${plural(projects, "project")}`;
  return (
    <span
      className="flex items-center gap-1 text-[11px] text-muted-fg tabular-nums"
      role="status"
      title={sweep.error ? `Last scan failed: ${sweep.error}` : sweep.lastDoneAt ? `Last scan ${ago(sweep.lastDoneAt)}` : undefined}
    >
      <Mascot state={state} size={30} className="-my-2" />
      {text}
    </span>
  );
}

function FixModelButton({ onClick }: { onClick: () => void }) {
  const settings = useSettings();
  const providers = useProviders();
  const provider = settings.data?.fix.provider ?? null;
  const models = useModels(provider);
  const status = providers.data?.find((p) => p.id === provider);
  const model = settings.data?.fix.model ?? models.data?.find((m) => m.isDefault)?.id ?? "default model";
  const ready = status ? status.installed && status.signedIn : undefined;
  const detect = settings.data?.detect.provider;
  // The dot is about fixes only: say what finds corrections, which is set separately.
  const title = settings.data ? `The dot shows whether the fix provider is ready. Finding corrections: ${detect ? PROVIDER_LABEL[detect] : "off"}.` : undefined;
  return (
    <button className="no-drag btn" onClick={onClick} aria-label="Fix provider and model" title={title}>
      <Dot tone={ready === undefined ? "neutral" : ready ? "success" : "warning"} />
      {settings.data ? (provider ? `Fixes: ${PROVIDER_LABEL[provider]} · ${model}` : "Fixes: no provider") : "Fixes: …"}
    </button>
  );
}
