import type { ProviderId } from "@tripup/contracts";
import { apiScope } from "./format.ts";
import { useResource } from "./live.tsx";

/** Queries several components share; TanStack Query loads each once and every user reads the same cache. */

export const useScopes = () => useResource(["scopes"], (client) => client.scopes());

export const useSettings = () => useResource(["settings"], (client) => client.settings());

/** How many session sources Tripup reads (Settings); null while settings load. None on: monitoring is paused. */
export function useSourcesOn(): number | null {
  const settings = useSettings();
  return settings.data ? Object.values(settings.data.sources).filter(Boolean).length : null;
}

export const useTripups = (scope: string) => useResource(["tripups", scope], (client) => client.tripups(apiScope(scope)));

export const useFollowups = (scope: string) => useResource(["followups", scope], (client) => client.followups(apiScope(scope)));

/** Provider status runs each CLI, so it loads once, not on every live change. */
export const useProviders = () => useResource(["providers"], (client) => client.providers(), { live: false });

export const useModels = (provider: ProviderId | null) => useResource(provider && ["models", provider], (client) => client.models(provider!), { live: false });

/** Projects whose repeated-correction detection waits for the user to review the detect prompt. */
export const useDetectStatus = () => useResource(["detect-status"], (client) => client.detectStatus());
