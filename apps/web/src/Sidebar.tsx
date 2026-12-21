import type { Nav, Navigate, Screen } from "./App.tsx";
import { apiScope } from "./format.ts";
import { Icon, type IconName } from "./icons.tsx";
import { useResource } from "./live.tsx";

export function Sidebar({ nav, navigate }: { nav: Nav; navigate: Navigate }) {
  const tripups = useResource(`tripups:${nav.scope}`, (client) => client.tripups(apiScope(nav.scope)));
  const followups = useResource(`followups:${nav.scope}`, (client) => client.followups(apiScope(nav.scope)));
  const item = (screen: Screen, icon: IconName, label: string, badge?: number) => (
    <button
      key={screen}
      aria-current={nav.screen === screen ? "page" : undefined}
      onClick={() => navigate({ screen })}
      className={`focus-ring flex items-center gap-2 rounded-md px-2 py-1 text-left text-xs ${nav.screen === screen ? "bg-selected text-fg" : "text-muted-fg hover:text-fg"}`}
    >
      <Icon name={icon} size={14} />
      {label}
      {badge !== undefined && <span className="ml-auto text-[11px] tabular-nums">{badge}</span>}
    </button>
  );
  return (
    <nav className="hair-r grid content-start gap-px bg-card px-2 py-2.5" aria-label="Sections">
      {item("tripups", "alert", "Trip-ups", tripups.data?.length)}
      {item("followups", "pulse", "Follow-up", followups.data?.length)}
      {item("files", "file", "Files")}
      {item("usage", "book", "Skills and docs")}
      <div className="px-2 pt-3 pb-1 text-[11px] text-muted-fg">Preferences</div>
      {item("settings", "settings", "Settings")}
    </nav>
  );
}
