'use client';

import { preferencesApi, type PreferencesApi } from '@agent-fabric/core/ui';

/** Core preference names and where `clientRegistry` reads them for the chat. */
const CHAT_KEYS = {
  instructions: 'systemInstructions',
  measurementUnits: 'measurementUnits',
} as const;

type Saved = Awaited<ReturnType<PreferencesApi['get']>>;

/** Shows a value only this browser holds, as the chat still sends it. */
function withLocal(saved: Saved): Saved {
  const shown: Record<string, unknown> = { ...saved };
  for (const [key, local] of Object.entries(CHAT_KEYS)) {
    const value = localStorage.getItem(local);
    if (!shown[key] && value && value !== 'auto') shown[key] = value;
  }
  return shown as Saved;
}

function keep(saved: Saved, keys: string[]) {
  for (const [key, local] of Object.entries(CHAT_KEYS)) {
    if (!keys.includes(key)) continue;
    const value = saved[key];
    if (value) localStorage.setItem(local, String(value));
    else localStorage.removeItem(local);
  }
  window.dispatchEvent(new Event('client-config-changed'));
}

/** Core's preferences client, mirroring what the chat reads into this browser. */
export function chatPreferencesApi(
  api: PreferencesApi = preferencesApi(),
): PreferencesApi {
  return {
    async get() {
      const saved = await api.get();
      keep(
        saved,
        Object.keys(CHAT_KEYS).filter((key) => saved[key]),
      );
      return withLocal(saved);
    },
    async update(patch) {
      const saved = await api.update(patch);
      keep(saved, Object.keys(patch));
      return withLocal(saved);
    },
  };
}
