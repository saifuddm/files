import { useEffect, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import { RadioGroup } from "radix-ui";
import type { Navigate } from "./App.tsx";
import type { Tone } from "./format.ts";
import { Mascot, type MascotState } from "./Mascot.tsx";
import { enterDetail, enterRows, useAnimation } from "./motion.ts";

export const Dot = ({ tone }: { tone: Tone }) => <span className="dot" data-tone={tone} aria-hidden />;

export const Spinner = ({ label }: { label?: string }) => (
  <LoaderCircle size={12} className="flex-none animate-spin text-muted-fg" role="progressbar" aria-hidden={false} aria-label={label ?? "Loading"} />
);

export function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section>
      <h3 className="section-h font-normal">{title}</h3>
      {children}
    </section>
  );
}

/** Placeholder text for an empty, loading, or failed pane, with Trip above it when the moment deserves it. */
export function Notice({ children, action, mascot }: { children: ReactNode; action?: ReactNode; mascot?: MascotState }) {
  return (
    <div className={`grid gap-2 px-3 py-3.5 text-xs text-muted-fg ${mascot ? "justify-items-center py-8 text-center" : ""}`}>
      {mascot && <Mascot state={mascot} size={88} />}
      <div className="max-w-[52ch] text-pretty">{children}</div>
      {action && <div>{action}</div>}
    </div>
  );
}

/** A button to Settings, where session sources and providers are chosen. */
export function SettingsButton({ navigate, children }: { navigate: Navigate; children: ReactNode }) {
  return (
    <button className="btn" onClick={() => navigate({ screen: "settings" })}>
      {children}
    </button>
  );
}

/** Every session source is off in Settings, so Tripup reads no new sessions: nothing is being checked. */
export function MonitoringPaused({ navigate }: { navigate: Navigate }) {
  return (
    <Notice mascot="idle" action={<SettingsButton navigate={navigate}>Turn on a session source</SettingsButton>}>
      <span role="status">
        <strong className="font-medium text-fg">Monitoring paused.</strong> Every session source is off in Settings, so Tripup reads no new sessions and finds no new
        trip-ups.
      </span>
    </Notice>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <Notice>
      <span className="flex items-center gap-2">
        <Spinner label={`Loading ${what}`} />
        Loading {what}…
      </span>
    </Notice>
  );
}

export function Failed({ error, retry }: { error: Error; retry?: () => void }) {
  return (
    <Notice
      mascot="tripped"
      action={
        retry && (
          <div>
            <button className="btn" onClick={retry}>
              Try again
            </button>
          </div>
        )
      }
    >
      <span role="alert" className="text-fg">
        {error.message}
      </span>
    </Notice>
  );
}

/** Left-hand column of a two-pane screen: scrolls, and holds notices and one or more `List`s. */
export function ListPane({ children }: { children: ReactNode }) {
  return <div className="hair-r min-w-0 overflow-y-auto">{children}</div>;
}

/**
 * A single-select list: Radix's radio group gives it roving focus, and arrow keys select as they move.
 * It opens scrolled to its selection, so coming back to a screen resumes at the selected row.
 */
export function List({ label, value, onValueChange, children }: { label: string; value: string | undefined; onValueChange: (value: string) => void; children: ReactNode }) {
  const ref = useAnimation<HTMLDivElement>(enterRows, []);
  useEffect(() => {
    ref.current?.querySelector('[data-state="checked"]')?.scrollIntoView?.({ block: "center" });
  }, [ref]);
  return (
    <RadioGroup.Root ref={ref} aria-label={label} orientation="vertical" value={value ?? ""} onValueChange={onValueChange} className="grid">
      {children}
    </RadioGroup.Root>
  );
}

export function ListItem({ value, title, meta }: { value: string; title: ReactNode; meta: ReactNode }) {
  return (
    <RadioGroup.Item
      value={value}
      // Rows off screen skip layout and paint until scrolled to: a list can have a thousand.
      className="focus-ring hair-b grid w-full min-w-0 gap-[3px] px-3 py-2.5 text-left [contain-intrinsic-size:auto_52px] [content-visibility:auto] hover:bg-muted data-[state=checked]:bg-selected"
    >
      <span className="text-xs text-pretty">{title}</span>
      <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-fg">{meta}</span>
    </RadioGroup.Item>
  );
}

/** A unified diff with added and removed lines tinted. */
export function Diff({ path, caption, diff }: { path: string; caption?: string; diff: string }) {
  const lines = diff.split("\n").filter((line) => !line.startsWith("--- ") && !line.startsWith("+++ ") && line !== "");
  return (
    <div className="ring-hair overflow-hidden rounded-md font-mono text-[11px] leading-[17px]">
      <div className="hair-b bg-card px-2.5 py-[5px] text-muted-fg">
        <span className="selectable">{path}</span>
        {caption && <span> · {caption}</span>}
      </div>
      <pre className="m-0 py-1.5 break-words whitespace-pre-wrap">
        {lines.map((line, i) => (
          <span
            key={i}
            className={`block px-2.5 ${
              line.startsWith("@@")
                ? "text-muted-fg"
                : line.startsWith("+")
                  ? "bg-[color-mix(in_srgb,var(--success)_14%,transparent)]"
                  : line.startsWith("-")
                    ? "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)]"
                    : ""
            }`}
          >
            {line}
          </span>
        ))}
      </pre>
    </div>
  );
}

/** The right-hand pane of a two-pane screen; it animates in when it mounts, so give each item its own key. */
export function Detail({ children }: { children: ReactNode }) {
  const ref = useAnimation<HTMLDivElement>(enterDetail, []);
  return (
    <div ref={ref} className="grid min-w-0 content-start gap-4 overflow-y-auto px-[18px] py-4">
      {children}
    </div>
  );
}

export function DetailTitle({ title, tags }: { title: string; tags: ReactNode }) {
  return (
    <div>
      <h2 className="selectable m-0 text-[13px] font-medium text-balance">{title}</h2>
      <div className="mt-1.5 flex flex-wrap gap-1.5">{tags}</div>
    </div>
  );
}
