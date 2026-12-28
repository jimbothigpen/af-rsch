'use client';

import { useEffect, useState } from 'react';
import { Loader2, Play, Sparkles } from 'lucide-react';
import { Switch } from '@headlessui/react';
import { toast } from 'sonner';

type RoleTarget = {
  providerId?: string;
  modelKey: string;
  timeoutMs?: number;
};

type RoleSlot = {
  enabled: boolean;
  targets: RoleTarget[];
  failOpen: boolean;
};

type RoleDef = {
  key: string;
  name: string;
  category: 'core' | 'deep' | 'retrieval' | 'vision' | 'audio' | 'privacy';
  env: string;
  description: string;
  placeholder: string;
};

const CATEGORY_LABELS: Record<RoleDef['category'], string> = {
  core: 'Core Search & Synthesis Pipeline',
  deep: 'Deep Research & Subagent Orchestration',
  retrieval: 'Embeddings & Cross-Encoder Reranking',
  vision: 'OCR & Document Vision',
  audio: 'Voice (STT / Audio / TTS)',
  privacy: 'Privacy & PII Firewall',
};

const CATEGORY_ORDER: RoleDef['category'][] = [
  'core',
  'deep',
  'retrieval',
  'vision',
  'audio',
  'privacy',
];

const inputCls =
  'w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-3 py-2 !text-xs text-af-dark-primary/80 dark:text-af-light-primary/80 placeholder:text-af-dark-primary/40 dark:placeholder:text-af-light-primary/40 focus-visible:outline-none focus-visible:border-light-300 dark:focus-visible:border-dark-300';

const formatTargets = (targets: RoleTarget[]): string =>
  targets
    .map((t) => (t.providerId ? `${t.providerId}::${t.modelKey}` : t.modelKey))
    .join(', ');

const parseTargets = (raw: string): RoleTarget[] =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const idx = s.indexOf('::');
      if (idx > 0) {
        return {
          providerId: s.slice(0, idx).trim(),
          modelKey: s.slice(idx + 2).trim(),
        };
      }
      return { modelKey: s };
    });

const ModelRoles = (_props: { fields?: any; values?: any }) => {
  const [definitions, setDefinitions] = useState<RoleDef[]>([]);
  const [roles, setRoles] = useState<Record<string, RoleSlot>>({});
  const [rawInputs, setRawInputs] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingRole, setTestingRole] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/admin/roles')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('Failed'))))
      .then((data) => {
        setDefinitions(data.definitions || []);
        setRoles(data.roles || {});
        const inputs: Record<string, string> = {};
        for (const [k, slot] of Object.entries<RoleSlot>(data.roles || {})) {
          inputs[k] = formatTargets(slot.targets || []);
        }
        setRawInputs(inputs);
      })
      .catch(() => toast.error('Failed to load model roles.'))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    setSaving(true);
    try {
      const payload: Record<string, RoleSlot> = {};
      for (const def of definitions) {
        const current = roles[def.key] || {
          enabled: false,
          targets: [],
          failOpen: true,
        };
        payload[def.key] = {
          ...current,
          targets: parseTargets(rawInputs[def.key] || ''),
        };
      }

      const res = await fetch('/api/admin/roles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roles: payload }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to save roles');
      setRoles(json.roles);
      toast.success('Model role routing saved.');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save model roles.');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (roleKey: string) => {
    setTestingRole(roleKey);
    try {
      const targets = parseTargets(rawInputs[roleKey] || '');
      const res = await fetch('/api/admin/roles/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: roleKey, targets }),
      });
      const json = await res.json();
      if (json.ok) {
        const extra = json.dimensions ? ` (${json.dimensions} dims)` : '';
        toast.success(`${roleKey} OK in ${json.latencyMs}ms${extra}`);
      } else {
        toast.error(`${roleKey} failed: ${json.error || 'Unknown error'}`);
      }
    } catch (err: any) {
      toast.error(err?.message || `Failed to test ${roleKey}`);
    } finally {
      setTestingRole(null);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center p-10 text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading model role routing...
      </div>
    );
  }

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
      <div className="rounded-lg border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 p-3 text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 flex items-start gap-2">
        <Sparkles className="h-4 w-4 text-af-accent-500 shrink-0 mt-0.5" />
        <span>
          Enter comma-separated model keys for ordered failover (e.g.{' '}
          <code>large-local, medium-local</code>). Optional services fail open
          by default when unreachable so searches continue uninterrupted.
        </span>
      </div>

      {CATEGORY_ORDER.map((category) => {
        const defs = definitions.filter((d) => d.category === category);
        if (defs.length === 0) return null;

        return (
          <div key={category} className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-af-dark-primary/60 dark:text-af-light-primary/60">
              {CATEGORY_LABELS[category]}
            </h3>

            {defs.map((def) => {
              const slot = roles[def.key] || {
                enabled: false,
                targets: [],
                failOpen: true,
              };
              return (
                <section
                  key={def.key}
                  className="rounded-xl border border-light-200 bg-light-primary/80 p-4 space-y-3 dark:border-dark-200 dark:bg-dark-primary/80"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                        {def.name}
                      </h4>
                      <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                        {def.description}{' '}
                        <span className="opacity-70">({def.env})</span>
                      </p>
                    </div>
                    <Switch
                      checked={slot.enabled}
                      onChange={(enabled) =>
                        setRoles((prev) => ({
                          ...prev,
                          [def.key]: { ...slot, enabled },
                        }))
                      }
                      className="group relative flex h-6 w-12 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-af-light-primary/10 p-1 transition-colors data-[checked]:bg-af-accent-500"
                    >
                      <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-af-light-primary shadow-lg transition group-data-[checked]:translate-x-6" />
                    </Switch>
                  </div>

                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <input
                      className={inputCls}
                      value={rawInputs[def.key] ?? ''}
                      placeholder={def.placeholder}
                      onChange={(e) =>
                        setRawInputs((prev) => ({
                          ...prev,
                          [def.key]: e.target.value,
                        }))
                      }
                    />
                    <button
                      type="button"
                      disabled={testingRole === def.key}
                      onClick={() => handleTest(def.key)}
                      className="px-3 py-2 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 transition flex items-center justify-center gap-1.5 shrink-0"
                    >
                      {testingRole === def.key ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3 w-3" />
                      )}
                      Test
                    </button>
                  </div>

                  {def.key === 'pii_guard' && (
                    <div className="flex items-center justify-between pt-1">
                      <span className="text-xs text-af-dark-primary/60 dark:text-af-light-primary/60">
                        Fail open when unavailable (continue without PII redaction)
                      </span>
                      <Switch
                        checked={slot.failOpen}
                        onChange={(failOpen) =>
                          setRoles((prev) => ({
                            ...prev,
                            [def.key]: { ...slot, failOpen },
                          }))
                        }
                        className="group relative flex h-5 w-10 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-af-light-primary/10 p-0.5 transition-colors data-[checked]:bg-af-status-success"
                      >
                        <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-af-light-primary shadow transition group-data-[checked]:translate-x-5" />
                      </Switch>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        );
      })}

      <div className="flex justify-end pt-2">
        <button
          type="button"
          disabled={saving}
          onClick={handleSave}
          className="px-4 py-2 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium disabled:opacity-70 hover:opacity-90 active:scale-95 transition flex items-center gap-1.5"
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Save Model Roles
        </button>
      </div>
    </div>
  );
};

export default ModelRoles;
