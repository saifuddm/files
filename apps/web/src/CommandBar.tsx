import { useEffect, useState, type ReactNode } from "react";
import { Command } from "cmdk";
import { BookOpen, CircleCheck, FileText, Folder, Globe, Settings, TriangleAlert, type LucideIcon } from "lucide-react";
import type { Nav, Navigate, Screen } from "./App.tsx";
import { ALL_SCOPE } from "./format.ts";
import { useScopes, useTripups } from "./resources.ts";
import { ALL_SCOPE_LABEL, GLOBAL_SCOPE_LABEL, scopeLabel } from "./Toolbar.tsx";

const SCREENS: Array<[Screen, LucideIcon, string]> = [
  ["tripups", TriangleAlert, "Trip-ups"],
  ["followups", CircleCheck, "Follow-up"],
  ["files", FileText, "Files"],
  ["usage", BookOpen, "Skills and docs"],
  ["settings", Settings, "Settings"],
];

/** ⌘K: jump to a screen, a scope, or a trip-up in the current scope, or search the project's file paths in Files. */
export function CommandBar({ open, onOpenChange, nav, navigate }: { open: boolean; onOpenChange: (open: boolean) => void; nav: Nav; navigate: Navigate }) {
  const scopes = useScopes();
  const tripups = useTripups(nav.scope);
  const [search, setSearch] = useState("");
  useEffect(() => {
    if (!open) setSearch("");
  }, [open]);

  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    document.addEventListener("keydown", toggle);
    return () => document.removeEventListener("keydown", toggle);
  }, [open, onOpenChange]);

  const go = (patch: Partial<Nav>) => {
    navigate(patch);
    onOpenChange(false);
  };
  const projects = scopes.data?.filter((scope) => scope.scope.kind === "project") ?? [];
  const project = nav.scope.startsWith("project:");
  const fileSearch = project && search.trim() !== "";

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Search and commands"
      overlayClassName="fixed inset-0 z-20 bg-black/20"
      contentClassName="ring-hair fixed top-[12vh] left-1/2 z-30 w-[560px] max-w-[calc(100vw-32px)] -translate-x-1/2 overflow-hidden rounded-xl bg-bg shadow-[0_16px_48px_-12px_rgb(0_0_0/0.35)]"
    >
      <Command.Input
        value={search}
        onValueChange={setSearch}
        placeholder={project ? "Search trip-ups, file paths, projects, and screens…" : "Search trip-ups, projects, and screens…"}
        className="hair-b w-full bg-transparent px-4 py-3 text-[13px] outline-none placeholder:text-muted-fg"
      />
      <Command.List className="max-h-[50vh] overflow-y-auto p-1.5">
        {/* File paths live in the core (thousands per project), so a search hands them to Files rather than filtering here. */}
        {fileSearch ? (
          <Group heading="Files" forceMount>
            <Item value="files-search" forceMount icon={FileText} onSelect={() => go({ screen: "files", fileQuery: search.trim(), file: null })}>
              Search file paths in {scopeLabel(nav.scope, scopes.data)} for “{search.trim()}”
            </Item>
          </Group>
        ) : (
          <Command.Empty className="px-3 py-6 text-center text-xs text-muted-fg">Nothing matches.</Command.Empty>
        )}
        <Group heading="Go to">
          {SCREENS.map(([screen, icon, label]) => (
            <Item key={screen} value={`screen ${label}`} icon={icon} onSelect={() => go({ screen })}>
              {label}
            </Item>
          ))}
        </Group>
        {tripups.data && tripups.data.length > 0 && (
          <Group heading="Trip-ups">
            {tripups.data.map((tripup) => (
              <Item key={tripup.key} value={`tripup ${tripup.key} ${tripup.title}`} icon={TriangleAlert} onSelect={() => go({ screen: "tripups", tripup: tripup.key })}>
                {tripup.title}
              </Item>
            ))}
          </Group>
        )}
        <Group heading="Scope">
          <Item value={`scope ${ALL_SCOPE_LABEL}`} icon={Globe} onSelect={() => go({ scope: ALL_SCOPE })}>
            {ALL_SCOPE_LABEL}
          </Item>
          <Item value={`scope ${GLOBAL_SCOPE_LABEL}`} icon={Globe} onSelect={() => go({ scope: "global" })}>
            {GLOBAL_SCOPE_LABEL}
          </Item>
          {projects.map((scope) => (
            <Item key={scope.key} value={`scope ${scope.key} ${scope.label}`} icon={Folder} onSelect={() => go({ scope: scope.key })}>
              {scope.label}
            </Item>
          ))}
        </Group>
      </Command.List>
    </Command.Dialog>
  );
}

function Group({ heading, forceMount, children }: { heading: string; forceMount?: boolean; children: ReactNode }) {
  return (
    <Command.Group heading={heading} forceMount={forceMount} className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:text-muted-fg">
      {children}
    </Command.Group>
  );
}

function Item({ value, icon: Icon, onSelect, forceMount, children }: { value: string; icon: LucideIcon; onSelect: () => void; forceMount?: boolean; children: ReactNode }) {
  return (
    <Command.Item value={value} onSelect={onSelect} forceMount={forceMount} className="flex cursor-default items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs data-[selected=true]:bg-selected">
      <Icon size={14} strokeWidth={1.75} className="flex-none text-muted-fg" />
      <span className="truncate">{children}</span>
    </Command.Item>
  );
}
