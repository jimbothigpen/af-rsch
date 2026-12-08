'use client';

import { ConfigAssistantPanel, readAgentSse } from '@agent-fabric/core/ui';
import type {
  ConfigAssistantEntry,
  ConfigAssistantRunner,
  ConfigDiff,
} from '@agent-fabric/core/ui';
import type { AgentEvent } from '@agent-fabric/core/agent';
import { useMemo } from 'react';

type RedactedConfig = Record<string, unknown>;

function toEntries(values: RedactedConfig): ConfigAssistantEntry[] {
  const out: ConfigAssistantEntry[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'object') {
      out.push({
        key,
        value: JSON.stringify(value),
        isSecret: false,
        updatedAt: null,
      });
      continue;
    }
    out.push({
      key,
      value: String(value),
      isSecret: false,
      updatedAt: null,
    });
  }
  return out;
}

const runner: ConfigAssistantRunner = {
  stream: async function* (input, options) {
    const res = await fetch('/api/admin/config-assistant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: input }),
      signal: options?.signal,
    });

    if (!res.ok || !res.body) {
      const yieldError: AgentEvent = {
        type: 'error',
        error: `Assistant request failed with ${res.status}`,
        finishReason: 'error',
      };
      yield yieldError;
      return;
    }

    yield* readAgentSse(res.body);
  },
};

async function applyDiff(diff: ConfigDiff): Promise<void> {
  const res = await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      key: diff.key,
      value: diff.action === 'delete' ? null : diff.after,
    }),
  });

  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as {
      message?: string;
    };
    throw new Error(json?.message || 'Failed to apply config change.');
  }
}

const ConfigAssistantSection = ({
  values,
}: {
  fields?: unknown;
  values?: RedactedConfig;
}) => {
  const config = useMemo(
    () => ({ toPublicEntries: () => toEntries(values ?? {}) }),
    [values],
  );

  return (
    <ConfigAssistantPanel
      config={config}
      runner={runner}
      applyDiff={applyDiff}
      service="af-rsch"
    />
  );
};

export default ConfigAssistantSection;