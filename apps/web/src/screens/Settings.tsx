import { useState } from "react";
import { RadioGroup, ToggleGroup } from "radix-ui";
import { Agent, Effort, ProviderId, type PromptPreview, type ProviderRole, type ProviderStatus, type Settings, type SettingsPatch } from "@tripup/contracts";
import { AGENT_LABEL, PROVIDER_LABEL } from "../format.ts";
import { useLive } from "../live.tsx";
import { useDetectStatus, useModels, useProviders, useScopes, useSettings } from "../resources.ts";
import { PromptConsent } from "./FixPanel.tsx";
import { Dot, Failed, Loading } from "../ui.tsx";

const ROLES: Array<{ role: ProviderRole; title: string; sub: string; none: string | null }> = [
  {
    role: "detect",
    title: "Find corrections in your messages",
    sub: "Runs on new sessions to spot rules you keep repeating. Short, frequent, and private, so a local model is the default; with none, repeated corrections aren't detected.",
    none: "None",
  },
  {
    role: "fix",
    title: "Write fixes",
    sub: "Runs once per trip-up you ask to fix. Needs a stronger model, so it uses an agent CLI you already signed in to.",
    none: null,
  },
];

const WINDOWS = [14, 30, 60, 90];

/** The radio value for "no provider". */
const NONE = "none";

function statusLine(status: ProviderStatus | undefined): { text: string; ready: boolean } {
  if (!status) return { text: "Checking…", ready: false };
  if (status.id === "ollama") return status.installed ? { text: `Running${status.version ? ` · ${status.version}` : ""}`, ready: true } : { text: "Not running", ready: false };
  if (!status.installed) return { text: "Not installed", ready: false };
  if (!status.signedIn) return { text: "Not signed in", ready: false };
  return { text: `Signed in${status.version ? ` · ${status.version}` : ""}`, ready: true };
}

export function SettingsScreen() {
  const settings = useSettings();
  const providers = useProviders();
  const { client, refresh } = useLive();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async (patch: SettingsPatch) => {
    setSaving(true);
    setError(null);
    try {
      await client.updateSettings(patch);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
      refresh();
    }
  };

  if (settings.error && !settings.data) return <Failed error={settings.error} retry={settings.refetch} />;
  if (!settings.data) return <Loading what="settings" />;
  const s = settings.data;

  return (
    <div className="h-full overflow-y-auto">
      <div className="grid max-w-[780px] content-start gap-5 px-[18px] py-4" aria-busy={saving}>
        {ROLES.map(({ role, title, sub, none }, i) => (
          <div key={role} className={`grid gap-2.5 ${i > 0 ? "hair-t pt-5" : ""}`}>
            <div>
              <h2 className="m-0 text-[13px] font-medium">{title}</h2>
              <p className="m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">{sub}</p>
            </div>
            <RadioGroup.Root
              className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-2"
              aria-label={`${title}: provider`}
              value={s[role].provider ?? NONE}
              onValueChange={(value) => save({ [role]: { provider: value === NONE ? null : (value as ProviderId), model: null } })}
            >
              {ProviderId.options.map((id) => {
                const status = providers.data?.find((p) => p.id === id);
                const line = providers.error ? { text: "Status unavailable", ready: true } : statusLine(status);
                return (
                  <ProviderCard
                    key={id}
                    value={id}
                    label={PROVIDER_LABEL[id]}
                    line={line.text}
                    ready={line.ready}
                    title={status?.detail ?? undefined}
                    disabled={saving || (!line.ready && s[role].provider !== id)}
                  />
                );
              })}
              {none && <ProviderCard value={NONE} label={none} line="Off" ready neutral disabled={saving} />}
            </RadioGroup.Root>
            <RoleOptions role={role} settings={s} saving={saving} save={save} />
            {role === "detect" && <DetectConsent />}
          </div>
        ))}

        <div className="hair-t grid gap-3 pt-5">
          <h2 className="m-0 text-[13px] font-medium">Follow-up and sources</h2>
          <label className="flex items-center gap-2.5 text-xs">
            Follow-up window
            <select className="control" value={s.followupWindowDays} disabled={saving} onChange={(e) => save({ followupWindowDays: Number(e.target.value) })}>
              {[...new Set([...WINDOWS, s.followupWindowDays])]
                .sort((a, b) => a - b)
                .map((days) => (
                  <option key={days} value={days}>
                    {days} days
                  </option>
                ))}
            </select>
            <span className="text-[11px] text-muted-fg">How far back the baseline reaches, and how long a fix is watched.</span>
          </label>
          <div className="grid gap-1.5" role="group" aria-label="Sources">
            {Agent.options.map((agent) => (
              <label key={agent} className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={s.sources[agent] ?? true} disabled={saving} onChange={(e) => save({ sources: { [agent]: e.target.checked } })} />
                Read {AGENT_LABEL[agent]} sessions
              </label>
            ))}
          </div>
        </div>

        {error && (
          <p className="m-0 text-xs text-danger" role="alert">
            {error}
          </p>
        )}
        <div className="hair-t pt-4">
          <p className="m-0 max-w-[64ch] text-xs text-pretty text-muted-fg">
            Tripup runs the official CLI you signed in to, so your token never touches the app, and runs count against your plan's normal limits. Its own runs stay out of
            your agent history.
          </p>
        </div>
      </div>
    </div>
  );
}

function ProviderCard(props: { value: string; label: string; line: string; ready: boolean; neutral?: boolean; title?: string; disabled: boolean }) {
  return (
    <RadioGroup.Item
      value={props.value}
      disabled={props.disabled}
      title={props.title}
      className="focus-ring ring-hair grid gap-0.5 rounded-lg bg-bg px-2.5 py-2 text-left data-[state=checked]:shadow-[0_0_0_1.5px_var(--accent)] data-[state=unchecked]:data-disabled:opacity-60"
    >
      <span className={`flex items-center gap-1.5 text-xs ${props.ready ? "" : "text-muted-fg"}`}>
        <Dot tone={props.ready && !props.neutral ? "success" : "neutral"} />
        {props.label}
      </span>
      <span className="truncate text-[11px] leading-4 text-muted-fg">{props.line}</span>
    </RadioGroup.Item>
  );
}

function RoleOptions({ role, settings, saving, save }: { role: ProviderRole; settings: Settings; saving: boolean; save: (patch: SettingsPatch) => void }) {
  const choice = settings[role];
  const models = useModels(choice.provider);
  if (!choice.provider) return null;
  const cli = choice.provider !== "ollama";
  return (
    <div className="flex flex-wrap items-center gap-2.5 text-xs">
      <label className="flex items-center gap-2">
        Model
        <select
          className="control max-w-[260px]"
          value={choice.model ?? ""}
          disabled={saving || !models.data}
          onChange={(e) => save({ [role]: { provider: choice.provider, model: e.target.value || null } })}
          aria-label={`${role} model`}
        >
          <option value="">Default{models.data?.find((m) => m.isDefault) ? ` (${models.data.find((m) => m.isDefault)!.label})` : ""}</option>
          {models.data?.map((model) => (
            <option key={model.id} value={model.id}>
              {model.label}
            </option>
          ))}
          {choice.model && models.data && !models.data.some((m) => m.id === choice.model) && <option value={choice.model}>{choice.model}</option>}
        </select>
      </label>
      {models.error && <span className="text-[11px] text-danger">{models.error.message}</span>}
      {cli && role === "fix" && (
        <ToggleGroup.Root
          type="single"
          className="ring-hair inline-flex rounded-md p-px"
          aria-label="Effort"
          value={settings.effort}
          disabled={saving}
          // A single toggle group lets the pressed item be turned off; effort always has a value.
          onValueChange={(effort) => effort && save({ effort: effort as Effort })}
        >
          {Effort.options.map((effort) => (
            <ToggleGroup.Item
              key={effort}
              value={effort}
              className="focus-ring rounded-[5px] px-2.5 py-0.5 text-xs text-muted-fg hover:text-fg data-[state=on]:bg-selected data-[state=on]:text-fg"
            >
              {effort[0]!.toUpperCase() + effort.slice(1)}
            </ToggleGroup.Item>
          ))}
        </ToggleGroup.Root>
      )}
      <span className="text-[11px] text-muted-fg">{!cli ? "Runs on this Mac; nothing leaves it." : role === "fix" ? "Effort applies to every Claude Code and Codex run." : "Uses the effort set for fixes below."}</span>
    </div>
  );
}

/**
 * With a detect provider that sends prompts off this Mac, each project's sessions are classified only
 * after its prompt is acknowledged (detect/run.ts): list the projects that wait, and let the user
 * review a project's prompt and allow it, bound to the provider and prompt shape shown.
 */
export function DetectConsent() {
  const status = useDetectStatus();
  const scopes = useScopes();
  const { client, refresh } = useLive();
  const [open, setOpen] = useState<{ key: string; preview: PromptPreview } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = status.data?.waiting ?? [];
  if (!status.data || status.data.local || !status.data.provider || waiting.length === 0) return null;
  const label = (key: string) => scopes.data?.find((s) => s.key === key)?.label ?? key;
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      refresh();
    }
  };
  return (
    <div className="grid gap-2" role="group" aria-label="Projects waiting for your OK">
      <p className="m-0 max-w-[64ch] text-xs text-pretty text-warning">
        Waiting for your OK in {waiting.length === 1 ? "1 project" : `${waiting.length} projects`}: repeated corrections aren't detected there until you review what{" "}
        {PROVIDER_LABEL[status.data.provider]} would receive.
      </p>
      {open ? (
        <PromptConsent
          preview={open.preview}
          busy={busy}
          scopeLabel={label(open.key)}
          onCancel={() => setOpen(null)}
          onSend={() =>
            act(async () => {
              await client.acknowledge("detect", open.key, { provider: open.preview.provider, shape: open.preview.shape });
              setOpen(null);
            })
          }
        />
      ) : (
        <ul className="m-0 grid list-none gap-1 p-0">
          {waiting.map((key) => (
            <li key={key} className="flex items-center gap-2 text-xs">
              <span className="min-w-0 truncate">{label(key)}</span>
              <button className="btn" disabled={busy} onClick={() => act(async () => setOpen({ key, preview: await client.detectPrompt(key) }))}>
                Review prompt
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="m-0 text-xs text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
