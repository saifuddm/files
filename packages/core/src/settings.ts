import { ProviderId, Settings, SettingsPatch, type ModelInfo, type ProviderChoice, type ProviderRole, type ProviderStatus } from "@tripup/contracts";
import { CoreError } from "./errors.ts";
import { transaction, type Db } from "./db/open.ts";
import type { Provider, Providers } from "./providers/index.ts";

/**
 * Settings persisted in SQLite (`settings(key, value)`), one row per top-level key, read over
 * defaults (docs/ARCHITECTURE.md, Providers): `detect` uses Ollama when it is running and has a
 * verified local model, else none; `fix` uses the first signed-in CLI.
 */

const STATUS_TTL_MS = 60_000;

export interface ResolvedChoice {
  provider: Provider;
  model: string;
  /** This provider and model run on this Mac (verified), so prompts need no acknowledgement. */
  local: boolean;
}

export class SettingsStore {
  private readonly db: Db;
  private readonly providers: Providers;
  private readonly statuses = new Map<ProviderId, { at: number; value: Promise<ProviderStatus> }>();

  constructor(db: Db, providers: Providers) {
    this.db = db;
    this.providers = providers;
  }

  /** A provider's status, cached for a minute (each check runs its CLI). */
  providerStatus(id: ProviderId, refresh = false): Promise<ProviderStatus> {
    const cached = this.statuses.get(id);
    if (!refresh && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.value;
    const value = this.providers[id].status();
    this.statuses.set(id, { at: Date.now(), value });
    return value;
  }

  providerStatuses(refresh = false): Promise<ProviderStatus[]> {
    return Promise.all((Object.keys(this.providers) as ProviderId[]).map((id) => this.providerStatus(id, refresh)));
  }

  async get(): Promise<Settings> {
    const stored = this.stored();
    return Settings.parse({
      detect: stored.detect ?? (await this.defaultChoice("detect")),
      fix: stored.fix ?? (await this.defaultChoice("fix")),
      effort: stored.effort ?? "medium",
      followupWindowDays: stored.followupWindowDays ?? 30,
      sources: this.sources(),
    });
  }

  /** Which agents' logs are read (no provider checks). */
  sources(): Settings["sources"] {
    return { claude: true, codex: true, antigravity: true, ...this.stored().sources };
  }

  /** Stores the changed keys; returns the effective settings. */
  async set(patch: SettingsPatch): Promise<Settings> {
    const upsert = this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    const stored = this.stored();
    transaction(this.db, () => {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        const merged = key === "sources" ? { ...stored.sources, ...(value as object) } : value;
        upsert.run(key, JSON.stringify(merged));
      }
    });
    return this.get();
  }

  /** A provider's models. */
  models(id: string): Promise<ModelInfo[]> {
    const parsed = ProviderId.safeParse(id);
    if (!parsed.success) throw new CoreError("not_found", `no provider ${JSON.stringify(id)}: use claude, codex, or ollama`);
    return this.providers[parsed.data].models();
  }

  /** The provider and model a role uses, or null when the role has none. */
  async resolve(role: ProviderRole): Promise<ResolvedChoice | null> {
    const choice = this.stored()[role] ?? (await this.defaultChoice(role));
    if (!choice.provider) return null;
    const provider = this.providers[choice.provider];
    const model = choice.model ?? (await provider.defaultModel(role));
    if (!model) return null;
    return { provider, model, local: provider.local && (await provider.isLocalModel(model)) };
  }

  private async defaultChoice(role: ProviderRole): Promise<ProviderChoice> {
    const ready = async (id: ProviderId) => {
      const status = await this.providerStatus(id);
      return status.installed && status.signedIn;
    };
    // Classification starts on its own only with a model verified to run on this Mac.
    if (role === "detect") return { provider: (await ready("ollama")) && (await this.providers.ollama.defaultModel(role)) !== null ? "ollama" : null, model: null };
    for (const id of ["claude", "codex"] as const) if (await ready(id)) return { provider: id, model: null };
    return { provider: null, model: null };
  }

  private stored(): SettingsPatch {
    const rows = this.db.prepare("SELECT key, value FROM settings").all() as Array<{ key: string; value: string }>;
    const raw = Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value) as unknown]));
    const parsed = SettingsPatch.safeParse(raw);
    return parsed.success ? parsed.data : {};
  }
}
