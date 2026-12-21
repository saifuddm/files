import { BookOpen, CircleCheck, FileText, Settings, TriangleAlert, type LucideIcon } from "lucide-react";
import type { Nav, Navigate, Screen } from "./App.tsx";
import { bump, useAnimation } from "./motion.ts";
import { useFollowups, useTripups } from "./resources.ts";

export function Sidebar({ nav, navigate }: { nav: Nav; navigate: Navigate }) {
  const tripups = useTripups(nav.scope);
  const followups = useFollowups(nav.scope);
  const item = (screen: Screen, Icon: LucideIcon, label: string, badge?: number) => (
    <button
      key={screen}
      aria-current={nav.screen === screen ? "page" : undefined}
      onClick={() => navigate({ screen })}
      className={`focus-ring flex items-center gap-2 rounded-md px-2 py-1 text-left text-xs ${nav.screen === screen ? "bg-selected text-fg" : "text-muted-fg hover:text-fg"}`}
    >
      <Icon size={14} strokeWidth={1.75} aria-hidden />
      {label}
      {badge !== undefined && <Badge count={badge} />}
    </button>
  );
  return (
    <nav className="hair-r grid content-start gap-px bg-card px-2 py-2.5" aria-label="Sections">
      {item("tripups", TriangleAlert, "Trip-ups", tripups.data?.length)}
      {item("followups", CircleCheck, "Follow-up", followups.data?.length)}
      {item("files", FileText, "Files")}
      {item("usage", BookOpen, "Skills and docs")}
      <div className="px-2 pt-3 pb-1 text-[11px] text-muted-fg">Preferences</div>
      {item("settings", Settings, "Settings")}
    </nav>
  );
}

/** A count that hops when it changes, so a new trip-up gets noticed. */
function Badge({ count }: { count: number }) {
  const ref = useAnimation<HTMLSpanElement>(bump, [count]);
  return (
    <span ref={ref} className="ml-auto text-[11px] tabular-nums">
      {count}
    </span>
  );
}
