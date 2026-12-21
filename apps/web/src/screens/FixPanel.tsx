import { useEffect, useState } from "react";
import { APPLICABLE_FIX_KINDS, type FixProposal, type PromptPreview, type TripupDetail } from "@tripup/contracts";
import type { Navigate } from "../App.tsx";
import { day, FIX_KIND_LABEL, PROVIDER_LABEL, scopeKeyOf, tildify } from "../format.ts";
import { useLive, useResource } from "../live.tsx";
import { Diff, Section, Spinner } from "../ui.tsx";

type Busy = "prompt" | "generate" | "apply" | "revert" | null;

const FIX_POLL_MS = 5000;

/** The latest fix proposal for a trip-up and everything that can be done with it. */
export function FixPanel({
  tripup,
  member,
  escalateFrom,
  onEscalationDone,
  navigate,
}: {
  tripup: TripupDetail;
  /** For a `fixPerMember` trip-up, the member being fixed (null: pick one first). */
  member: string | null;
  escalateFrom: number | null;
  onEscalationDone: () => void;
  navigate: Navigate;
}) {
  const { client, refresh } = useLive();
  const fixes = useResource(tripup.applicable ? `fixes:${tripup.key}` : null, (c) => c.fixes(tripup.key));
  const latest =
    fixes.data?.filter((fix) => fix.member === member).reduce<FixProposal | null>((best, fix) => (!best || fix.id > best.id ? fix : best), null) ?? null;
  const target = member ?? undefined;
  // Completion normally arrives as a fix_updated event; while generating, poll too in case it was missed.
  const pollId = latest?.status === "generating" ? latest.id : null;
  const reloadFixes = fixes.reload;
  useEffect(() => {
    if (pollId === null) return;
    const timer = setInterval(reloadFixes, FIX_POLL_MS);
    return () => clearInterval(timer);
  }, [pollId, reloadFixes]);
  const [preview, setPreview] = useState<PromptPreview | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (what: Exclude<Busy, null>, action: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      refresh();
    }
  };

  /** Shows the exact prompt first unless this scope already agreed to send prompts to this provider. */
  const start = () =>
    run("prompt", async () => {
      const prompt = await client.fixPrompt(tripup.key, escalateFrom ?? undefined, target);
      if (!prompt.provider) throw new Error("No fix provider is set. Choose Claude Code or Codex in Settings.");
      if (prompt.acknowledged) {
        await client.generateFix(tripup.key, escalateFrom ?? undefined, target);
        onEscalationDone();
      } else setPreview(prompt);
    });

  /** Acknowledges exactly the provider and prompt shape that was shown, then generates. */
  const acknowledgeAndGenerate = (shown: PromptPreview) =>
    run("generate", async () => {
      await client.acknowledge("fix", scopeKeyOf(tripup.scope), { provider: shown.provider, shape: shown.shape });
      setPreview(null);
      await client.generateFix(tripup.key, escalateFrom ?? undefined, target);
      onEscalationDone();
    });

  if (!tripup.applicable) {
    return (
      <Section title="Suggested fix">
        <p className="m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">
          {tripup.noFixReason === "manual_only"
            ? "Every skill here is manual-only: agents never load them on their own, so there is nothing to fix. Remove the ones you don't use."
            : tripup.noFixReason === "not_found"
            ? "This file is not in the project's main checkout as a text file Tripup may change: it was deleted or renamed, or it exists only in a worktree. Fix it there by hand."
            : tripup.document === null
            ? "These skills come from a plugin or synced from claude.ai, which Tripup never edits. Turn the plugin off or remove the skills you don't use."
            : "This document is read-only to Tripup (a plugin cache or a synced skill), so there is no fix to apply here."}
        </p>
      </Section>
    );
  }

  if (fixes.error && !fixes.data) return <Section title="Suggested fix">{<p className="m-0 text-xs text-danger">{fixes.error.message}</p>}</Section>;
  if (!fixes.data) return null;

  const generating = busy === "generate" || latest?.status === "generating";
  const kindLabel = latest?.kind ? FIX_KIND_LABEL[latest.kind].toLowerCase() : null;
  const by = latest ? `${PROVIDER_LABEL[latest.provider]}${latest.model ? `, ${latest.model}` : ""}` : "";
  const shown = latest && latest.status !== "generating" && latest.status !== "failed" ? latest : null;

  return (
    <Section title={shown && kindLabel ? `Suggested fix: ${kindLabel}` : "Suggested fix"}>
      <div className="grid gap-3">
        {escalateFrom !== null && !generating && (
          <p className="m-0 max-w-[64ch] text-xs text-pretty">The previous fix did not work. Tripup will ask for the next, stronger kind of fix and say why the last one failed.</p>
        )}

        {preview ? (
          <PromptConsent preview={preview} busy={busy !== null} onSend={() => acknowledgeAndGenerate(preview)} onCancel={() => setPreview(null)} />
        ) : generating ? (
          <p className="m-0 flex items-center gap-2 text-xs text-muted-fg" role="status">
            <Spinner label="Generating a fix" />
            Writing a fix{latest?.status === "generating" ? ` with ${by}` : ""}… This can take a few minutes.
          </p>
        ) : shown ? (
          <ProposalView proposal={shown} by={by} />
        ) : latest?.status === "failed" ? (
          <div className="grid gap-2">
            <p className="m-0 text-xs text-danger" role="alert">
              Generating a fix failed: {latest.error}
            </p>
            {latest.rawOutput && (
              <details className="text-xs">
                <summary className="text-muted-fg">Provider output</summary>
                <pre className="box mt-1 max-h-48 overflow-y-auto">{latest.rawOutput}</pre>
              </details>
            )}
          </div>
        ) : (
          <p className="m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">
            No fix yet. Tripup sends this trip-up's evidence and the current text of {member ? tildify(member) : tripup.document ? tildify(tripup.document.relPath) : "the documents"} to your fix
            provider and shows the change before anything is written.
          </p>
        )}

        {error && (
          <p className="m-0 text-xs text-danger" role="alert">
            {error}
          </p>
        )}

        {!preview && !generating && (
          <div className="flex flex-wrap items-center gap-2">
            {shown?.status === "ready" && shown.applicable && (
              <button className="btn btn-primary" disabled={busy !== null} onClick={() => run("apply", () => client.applyFix(shown.id))}>
                {busy === "apply" ? "Applying…" : "Apply and watch"}
              </button>
            )}
            {shown?.status === "reverted" && shown.applicable && (
              <button className="btn" disabled={busy !== null} onClick={() => run("apply", () => client.applyFix(shown.id))}>
                Apply again
              </button>
            )}
            {shown?.status === "applied" && (
              <>
                <button className="btn btn-primary" onClick={() => navigate({ screen: "followups", followup: shown.id })}>
                  See follow-up
                </button>
                <button className="btn" disabled={busy !== null} onClick={() => run("revert", () => client.revertFix(shown.id))}>
                  {busy === "revert" ? "Reverting…" : "Revert"}
                </button>
              </>
            )}
            {/* An applied fix that is not working (escalation from Follow-up) gets a stronger one. */}
            {(shown?.status !== "applied" || escalateFrom !== null) && (
              <button className={shown?.status === "ready" || shown?.status === "applied" ? "btn" : "btn btn-primary"} disabled={busy !== null} onClick={start}>
                {busy === "prompt"
                  ? "Preparing…"
                  : escalateFrom !== null
                    ? "Generate a stronger fix"
                    : latest
                      ? latest.status === "failed"
                        ? "Try again"
                        : "Generate another"
                      : "Generate fix"}
              </button>
            )}
          </div>
        )}
      </div>
    </Section>
  );
}

function ProposalView({ proposal, by }: { proposal: FixProposal; by: string }) {
  const textOnly = proposal.kind !== null && !APPLICABLE_FIX_KINDS.includes(proposal.kind);
  return (
    <div className="grid gap-3">
      {proposal.summary && <p className="selectable m-0 max-w-[64ch] text-xs text-pretty">{proposal.summary}</p>}
      {proposal.changes.map((change) => (
        <Diff key={change.path} path={tildify(change.path)} caption={`${change.newFile ? "new file · " : ""}written by ${by}`} diff={change.diff} />
      ))}
      {proposal.rationale && <p className="selectable m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">{proposal.rationale}</p>}
      {proposal.status === "applied" && proposal.appliedAt && (
        <p className="m-0 text-xs text-muted-fg">Applied {day(proposal.appliedAt)}. Follow-up compares new sessions with the ones before.</p>
      )}
      {proposal.status === "reverted" && proposal.revertedAt && <p className="m-0 text-xs text-muted-fg">Reverted {day(proposal.revertedAt)}; the files are back to what they were.</p>}
      {textOnly && (
        <p className="m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">
          {FIX_KIND_LABEL[proposal.kind!]}s are shown as text only: Tripup doesn't install them. Copy the change into place yourself.
        </p>
      )}
      {!textOnly && !proposal.applicable && proposal.status === "ready" && (
        <p className="m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">One of these files is read-only to Tripup, so this fix is shown without apply.</p>
      )}
    </div>
  );
}

/** The exact prompt a provider would get, shown before the first send for a role and scope; sending acknowledges what was shown. */
export function PromptConsent({
  preview,
  busy,
  onSend,
  onCancel,
  scopeLabel,
}: {
  preview: PromptPreview;
  busy: boolean;
  onSend: () => void;
  onCancel: () => void;
  /** For detect prompts: the project's name. */
  scopeLabel?: string;
}) {
  const provider = preview.provider ? PROVIDER_LABEL[preview.provider] : "the provider";
  const vendor = preview.provider === "codex" ? "OpenAI" : preview.provider === "ollama" ? "Ollama's cloud" : "Anthropic";
  const detect = preview.role === "detect";
  return (
    <div className="ring-hair grid gap-2.5 rounded-lg p-3">
      <div className="text-xs font-medium">
        {detect ? `Before Tripup looks for corrections in ${scopeLabel ?? "this project"}, here is what it sends` : "Before the first fix in this scope, here is exactly what Tripup sends"}
      </div>
      <p className="m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">
        {provider}
        {preview.model ? ` (${preview.model})` : ""} receives this prompt and sends it to {vendor}.{" "}
        {detect
          ? "Each new session's messages that look like corrections are sent like this sample. You're asked once per project and provider."
          : "It includes evidence excerpts from your sessions and the content of the documents it would change. You're asked once per scope and provider."}
      </p>
      <pre className="box m-0 max-h-72 overflow-y-auto" aria-label="Prompt">
        {preview.prompt}
      </pre>
      <div className="flex gap-2">
        <button className="btn btn-primary" disabled={busy} onClick={onSend}>
          {detect ? `Send to ${provider} for ${scopeLabel ?? "this project"}` : `Send to ${provider} and generate`}
        </button>
        <button className="btn" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
