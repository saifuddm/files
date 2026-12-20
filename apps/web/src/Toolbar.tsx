import { useEffect, useRef, useState } from "react";
import type { ScopeSummary } from "@tripup/contracts";
import type { Nav, Navigate } from "./App.tsx";
import { ago, ALL_SCOPE, count, plural, PROVIDER_LABEL } from "./format.ts";
import { Icon } from "./icons.tsx";
import { useLive } from "./live.tsx";
import { useModels, useProviders, useScopes, useSettings } from "./resources.ts";
import { Dot, Spinner } from "./ui.tsx";

export const ALL_SCOPE_LABEL = "All projects and global skills";
export const GLOBAL_SCOPE_LABEL = "Global skills";

export function scopeLabel(key: string, scopes: readonly ScopeSummary[] | undefined): string {
  if (key === ALL_SCOPE) return ALL_SCOPE_LABEL;
  if (key === "global") return GLOBAL_SCOPE_LABEL;
  return scopes?.find((scope) => scope.key === key)?.label ?? "…";
}

export function Toolbar({ nav, navigate, desktop }: { nav: Nav; navigate: Navigate; desktop: boolean }) {
  const scopes = useScopes();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>("[aria-checked=true]")?.focus();
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) {
        setOpen(false);
        if (event instanceof KeyboardEvent) button.current?.focus();
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  const projects = scopes.data?.filter((scope) => scope.scope.kind === "project") ?? [];
  const global = scopes.data?.find((scope) => scope.key === "global");
  const option = (scope: ScopeSummary | undefined, key: string, label: string, sub: string) => (
    <button
      key={key}
      role="menuitemradio"
      aria-checked={nav.scope === key}
      className="focus-ring grid w-full grid-cols-[minmax(0,1fr)_auto_14px] items-baseline gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted"
      onClick={() => {
        navigate({ scope: key });
        setOpen(false);
        button.current?.focus();
      }}
      title={scope?.root ?? undefined}
    >
      <span className="truncate text-xs">{label}</span>
      <span className="text-[11px] text-muted-fg tabular-nums">{sub}</span>
      {nav.scope === key ? <Icon name="check" size={12} /> : <span />}
    </button>
  );

  return (
    <header className={`drag hair-b relative flex h-[38px] items-center gap-2.5 bg-card pr-3 ${desktop ? "pl-[78px]" : "pl-3"}`}>
      <button
        ref={button}
        className="no-drag btn min-w-0 !px-2"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Scope"
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name={nav.scope === "global" || nav.scope === ALL_SCOPE ? "globe" : "folder"} size={13} />
        <span className="truncate">{scopeLabel(nav.scope, scopes.data)}</span>
        <Icon name="chevron" size={12} className="text-muted-fg" />
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label="Scope"
          className="no-drag ring-hair absolute top-[34px] z-10 max-h-[70vh] w-[320px] overflow-y-auto rounded-lg bg-bg p-1.5 shadow-[0_8px_24px_-6px_rgb(0_0_0/0.25)]"
          style={{ left: desktop ? 74 : 8 }}
        >
          {option(undefined, ALL_SCOPE, ALL_SCOPE_LABEL, scopes.data ? plural(scopes.data.reduce((sum, s) => sum + s.tripups, 0), "trip-up") : "")}
          {option(global, "global", GLOBAL_SCOPE_LABEL, global ? plural(global.tripups, "trip-up") : "")}
          <div className="px-2 pt-1.5 pb-0.5 text-[11px] text-muted-fg">One project</div>
          {projects.map((scope) => option(scope, scope.key, scope.label, plural(scope.sessions, "session")))}
          {scopes.data && projects.length === 0 && <div className="px-2 py-1.5 text-xs text-muted-fg">No projects yet</div>}
        </div>
      )}
      <span className="flex-1" />
      <ScanStatus projects={projects.length} scope={nav.scope === ALL_SCOPE ? null : scopeLabel(nav.scope, scopes.data)} />
      <FixModelButton onClick={() => navigate({ screen: "settings" })} />
    </header>
  );
}

function ScanStatus({ projects, scope }: { projects: number; scope: string | null }) {
  const { sweep } = useLive();
  const settings = useSettings();
  const agents = settings.data ? Object.values(settings.data.sources).filter(Boolean).length : 0;
  if (sweep.running) {
    return (
      <span className="flex items-center gap-1.5 text-[11px] text-muted-fg tabular-nums" role="status">
        <Spinner label="Reading sessions" />
        {sweep.total > 0 ? `Reading sessions · ${count(sweep.done)} of ${count(sweep.total)} files` : "Reading sessions…"}
      </span>
    );
  }
  return (
    <span
      className="flex items-center gap-1 text-[11px] text-muted-fg"
      role="status"
      title={sweep.error ? `Last scan failed: ${sweep.error}` : sweep.lastDoneAt ? `Last scan ${ago(sweep.lastDoneAt)}` : undefined}
    >
      <Icon name="activity" size={12} />
      {sweep.error ? "Last scan failed" : scope ? `Watching ${scope} · ${plural(agents, "agent")}` : `Watching ${plural(agents, "agent")} in ${plural(projects, "project")}`}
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
  return (
    <button className="no-drag btn" onClick={onClick} aria-label="Fix provider and model">
      <Dot tone={ready === undefined ? "neutral" : ready ? "success" : "warning"} />
      {settings.data ? (provider ? `Fixes: ${PROVIDER_LABEL[provider]} · ${model}` : "Fixes: no provider") : "Fixes: …"}
    </button>
  );
}
