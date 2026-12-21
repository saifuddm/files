import { useEffect, useState } from "react";
import { FIX_LADDER, type Followup, type FollowupDetail, type FollowupSession } from "@tripup/contracts";
import type { Nav, Navigate } from "../App.tsx";
import { day, FIX_KIND_LABEL, plural, scopeTag, VERDICT_LABEL, VERDICT_TONE } from "../format.ts";
import { useLive, useResource } from "../live.tsx";
import { useFollowups, useScopes } from "../resources.ts";
import { scopeLabel } from "../Toolbar.tsx";
import { Mascot } from "../Mascot.tsx";
import { Detail, DetailTitle, Dot, Failed, List, ListItem, ListPane, Loading, Notice, Section } from "../ui.tsx";

/** Squares shown for the "after" row before there is enough to judge. */
const MIN_AFTER_SQUARES = 10;

export function FollowupsScreen({ nav, navigate }: { nav: Nav; navigate: Navigate }) {
  const scopes = useScopes();
  const list = useFollowups(nav.scope);
  const items = [...(list.data ?? [])].sort((a, b) => b.appliedAt.localeCompare(a.appliedAt));
  const selected = items.find((f) => f.proposalId === nav.followup) ?? items[0] ?? null;

  useEffect(() => {
    if (selected && selected.proposalId !== nav.followup) navigate({ followup: selected.proposalId });
  }, [selected, nav.followup, navigate]);

  return (
    <div className="grid h-full grid-cols-[300px_minmax(0,1fr)]">
      <ListPane>
        {list.error && !list.data ? (
          <Failed error={list.error} retry={list.refetch} />
        ) : !list.data ? (
          <Loading what="follow-ups" />
        ) : items.length === 0 ? (
          <Notice mascot="idle">
            Nothing to follow up in {scopeLabel(nav.scope, scopes.data)} yet. Apply a fix from Trip-ups and Tripup compares the sessions after it with the ones before.
          </Notice>
        ) : (
          <List label="Follow-ups" value={selected ? String(selected.proposalId) : undefined} onValueChange={(id) => navigate({ followup: Number(id) })}>
            {items.map((followup) => (
              <ListItem key={followup.proposalId} value={String(followup.proposalId)} title={followup.title} meta={<FollowupMeta followup={followup} />} />
            ))}
          </List>
        )}
      </ListPane>
      {selected ? <FollowupDetailPane key={selected.proposalId} id={selected.proposalId} navigate={navigate} /> : <div />}
    </div>
  );
}

function FollowupMeta({ followup }: { followup: Followup }) {
  if (followup.revertedAt) return <span className="tag">Reverted</span>;
  return (
    <>
      {followup.verdict ? (
        <>
          <Dot tone={VERDICT_TONE[followup.verdict]} />
          <span>{VERDICT_LABEL[followup.verdict]}</span>
        </>
      ) : (
        <span>{plural(followup.recurrences ?? 0, "recurrence")}</span>
      )}
      <span className="tag">{FIX_KIND_LABEL[followup.kind]}</span>
    </>
  );
}

function FollowupDetailPane({ id, navigate }: { id: number; navigate: Navigate }) {
  const detail = useResource(["followup", id], (client) => client.followup(id));
  if (detail.error && !detail.data) return <Failed error={detail.error} retry={detail.refetch} />;
  if (!detail.data) return <Loading what="the follow-up" />;
  return <FollowupView followup={detail.data} navigate={navigate} />;
}

/** One sentence that says what the numbers mean. */
export function verdictSentence(f: Followup): string {
  const { baselineEligible: be, baselineTripped: bt, eligible: n, tripped: k, inScope } = f.counts;
  const before = `against ${bt} of ${be} before`;
  if (f.verdict === null && f.detector === "misled_by_file") {
    if (n === 0) return inScope > 0 ? `No session that read the file has the fix yet: commit and merge it. ${plural(inScope, "session")} ran in this scope since.` : "No session has read the file since the fix.";
    return `Corrected again after reading the file in ${f.recurrences ?? 0} of ${plural(n, "session")} that had the fix, against ${bt} of ${be} before.`;
  }
  if (f.verdict === null) return `${plural(f.recurrences ?? 0, "session")} repeated the correction since the fix.`;
  switch (f.verdict) {
    case "not_merged":
      return `No session has the fix yet: commit and merge it. ${plural(inScope, "session")} ran in this scope since, none with the fixed file.`;
    case "no_baseline":
      return `Only ${plural(be, "session")} met the conditions before the fix, too few to judge. ${k} of ${n} tripped since.`;
    case "working":
      if (f.detector === "unused_skill") return "Working. Sessions load, run, or read the skill again since the fix.";
      return `Stopped. ${k} trip-up${k === 1 ? "" : "s"} in ${plural(n, "session")} since the fix, ${before}.`;
    case "failing":
      return `Not working. Agents still tripped in ${k} of ${n} sessions after the fix, ${before}.${f.nextRung ? ` The next step up is a ${FIX_KIND_LABEL[f.nextRung].toLowerCase()}.` : ""}`;
    case "watching":
      if (f.detector === "unused_skill") return "Watching. No session has loaded, run, or read the skill since the fix; the first one that does counts as working.";
      return n === 0 ? `Watching. No session that meets the conditions has finished since the fix.` : `Watching. ${k} of ${n} sessions tripped since the fix, ${before}.`;
    case "inconclusive":
      return `Inconclusive after ${plural(n, "session")}: ${k} tripped, ${before}.`;
  }
}

export function FollowupView({ followup, navigate }: { followup: FollowupDetail; navigate: Navigate }) {
  const scopes = useScopes();
  const { client, refresh } = useLive();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const before = followup.sessions.filter((s) => s.phase === "baseline");
  const after = followup.sessions.filter((s) => s.phase === "after");
  const tone = followup.verdict ? VERDICT_TONE[followup.verdict] : "neutral";
  // Trip celebrates a fix that works and falls over one that doesn't; other verdicts keep the dot.
  const verdictMascot = followup.revertedAt ? null : followup.verdict === "working" ? "happy" : followup.verdict === "failing" ? "tripped" : null;
  const waiting = followup.revertedAt || followup.verdict === "working" || followup.verdict === "failing" ? 0 : Math.max(0, MIN_AFTER_SQUARES - after.length);

  const revert = async () => {
    setBusy(true);
    setError(null);
    try {
      await client.revertFix(followup.proposalId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      refresh();
    }
  };

  return (
    <Detail>
      <DetailTitle
        title={followup.title}
        tags={
          <>
            <span className="tag">{scopeTag(followup.scope, scopes.data)}</span>
            <span className="tag">{FIX_KIND_LABEL[followup.kind]}</span>
            <span className="tag">Applied {day(followup.appliedAt)}</span>
            {followup.revertedAt && <span className="tag">Reverted {day(followup.revertedAt)}</span>}
          </>
        }
      />
      {verdictMascot ? (
        <p className="m-0 flex max-w-[64ch] items-center gap-3 text-xs text-pretty">
          <Mascot state={verdictMascot} size={56} />
          <span>{verdictSentence(followup)}</span>
        </p>
      ) : (
        <p className="m-0 flex max-w-[64ch] items-baseline gap-2 text-xs text-pretty">
          <span className="translate-y-[-1px]">
            <Dot tone={tone} />
          </span>
          <span>{verdictSentence(followup)}</span>
        </p>
      )}

      {followup.detector !== "unused_skill" && (
        <Section title="One square per session that met the trip-up's conditions">
          <div className="grid gap-2">
            <SquaresRow label="Before fix" sessions={before} waiting={0} />
            <SquaresRow label="After fix" sessions={after} waiting={waiting} />
          </div>
          <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-muted-fg">
            <span className="flex items-center gap-1">
              <Square kind="bad" />
              Tripped
            </span>
            <span className="flex items-center gap-1">
              <Square kind="ok" />
              Clean
            </span>
            <span className="flex items-center gap-1">
              <Square kind="wait" />
              Still to watch
            </span>
          </div>
        </Section>
      )}

      <Section title="Fix strength, weakest to strongest">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-fg">
          {[...FIX_LADDER, "architecture" as const].map((kind) => {
            const now = kind === followup.kind;
            const next = kind === followup.nextRung;
            return (
              <span
                key={kind}
                aria-current={now ? "step" : undefined}
                className={`rounded px-2 py-px ${now ? "text-fg shadow-[0_0_0_1px_var(--foreground)]" : next ? "border border-dashed border-muted-fg" : "ring-hair"}`}
              >
                {kind === "architecture" ? "Architecture" : FIX_KIND_LABEL[kind]}
              </span>
            );
          })}
        </div>
      </Section>

      {error && (
        <p className="m-0 text-xs text-danger" role="alert">
          {error}
        </p>
      )}
      {!followup.revertedAt && (
        <div className="flex flex-wrap items-center gap-2">
          {followup.verdict === "failing" && followup.nextRung && (
            <button
              className="btn btn-primary"
              onClick={() => navigate({ screen: "tripups", tripup: followup.tripupKey, escalate: { key: followup.tripupKey, from: followup.proposalId } })}
            >
              Try a {FIX_KIND_LABEL[followup.nextRung].toLowerCase()} instead
            </button>
          )}
          <button className="btn" disabled={busy} onClick={revert}>
            {busy ? "Reverting…" : "Revert"}
          </button>
          <button className="btn btn-plain" onClick={() => navigate({ screen: "tripups", tripup: followup.tripupKey })}>
            Open trip-up
          </button>
        </div>
      )}
    </Detail>
  );
}

function SquaresRow({ label, sessions, waiting }: { label: string; sessions: FollowupSession[]; waiting: number }) {
  const tripped = sessions.filter((s) => s.tripped).length;
  return (
    <div className="grid grid-cols-[72px_minmax(0,1fr)_100px] items-center gap-2.5 text-xs">
      <span className="text-[11px] text-muted-fg">{label}</span>
      <span className="flex flex-wrap gap-1" aria-label={`${label}: ${tripped} of ${sessions.length} tripped`}>
        {sessions.map((s) => (
          <Square key={s.sessionId} kind={s.tripped ? "bad" : "ok"} title={`${day(s.startedAt)} · ${s.agent}${s.tripped ? " · tripped" : ""}`} />
        ))}
        {Array.from({ length: waiting }, (_, i) => (
          <Square key={`w${i}`} kind="wait" />
        ))}
      </span>
      <span className="text-right text-[11px] text-muted-fg tabular-nums">
        {tripped} of {sessions.length} tripped
      </span>
    </div>
  );
}

function Square({ kind, title }: { kind: "bad" | "ok" | "wait"; title?: string }) {
  const style =
    kind === "bad"
      ? "bg-tripped"
      : kind === "ok"
        ? "shadow-[inset_0_0_0_1px_var(--muted-foreground)]"
        : "border border-dashed border-muted-fg/60 bg-grid";
  return <i data-pop className={`block size-3 rounded-[3px] ${style}`} title={title} />;
}
