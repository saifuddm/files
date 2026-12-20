import type { ProviderId } from "@tripup/contracts";
import { useResource } from "./live.tsx";

/** Resources several screens share; each component that uses one loads it once per live revision. */

export const useScopes = () => useResource("scopes", (client) => client.scopes());

export const useSettings = () => useResource("settings", (client) => client.settings());

/** Provider status runs each CLI, so it loads once per mount, not on every live change. */
export const useProviders = () => useResource("providers", (client) => client.providers(), { live: false });

export const useModels = (provider: ProviderId | null) =>
  useResource(provider && `models:${provider}`, (client) => client.models(provider!), { live: false });

/** Projects whose repeated-correction detection waits for the user to review the detect prompt. */
export const useDetectStatus = () => useResource("detect-status", (client) => client.detectStatus());
