import type { ReactNode } from "react";
import type { Tone } from "./format.ts";

export const Dot = ({ tone }: { tone: Tone }) => <span className="dot" data-tone={tone} aria-hidden />;

export const Spinner = ({ label }: { label?: string }) => <span className="spinner" role="progressbar" aria-label={label ?? "Loading"} />;

export function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section>
      <h3 className="section-h font-normal">{title}</h3>
      {children}
    </section>
  );
}

/** Placeholder text for an empty, loading, or failed pane. */
export function Notice({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid gap-2 px-3 py-3.5 text-xs text-muted-fg">
      <div className="max-w-[52ch] text-pretty">{children}</div>
      {action}
    </div>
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

/** Left-hand list of a two-pane screen. */
export function ListPane({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="hair-r min-w-0 overflow-y-auto" role="listbox" aria-label={label}>
      {children}
    </div>
  );
}

export function ListItem({ selected, onSelect, title, meta }: { selected: boolean; onSelect: () => void; title: ReactNode; meta: ReactNode }) {
  return (
    <button
      role="option"
      aria-selected={selected}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const sibling = (event.key === "ArrowDown" ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling) as HTMLButtonElement | null;
        sibling?.focus();
        sibling?.click();
      }}
      className={`focus-ring hair-b grid w-full min-w-0 gap-[3px] px-3 py-2.5 text-left ${selected ? "bg-selected" : "hover:bg-muted"}`}
    >
      <span className="text-xs text-pretty">{title}</span>
      <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-fg">{meta}</span>
    </button>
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

export function Detail({ children }: { children: ReactNode }) {
  return <div className="grid min-w-0 content-start gap-4 overflow-y-auto px-[18px] py-4">{children}</div>;
}

export function DetailTitle({ title, tags }: { title: string; tags: ReactNode }) {
  return (
    <div>
      <h2 className="selectable m-0 text-[13px] font-medium text-balance">{title}</h2>
      <div className="mt-1.5 flex flex-wrap gap-1.5">{tags}</div>
    </div>
  );
}
