'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, Download, KeyRound, Loader2, Plus, Smartphone, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

type ApiKeyItem = {
  id: string;
  userId: string | null;
  name: string;
  keyPrefix: string;
  scopes: string[];
  rateLimitRpm: number;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};

const ALL_SCOPES = [
  { id: 'search', label: 'search' },
  { id: 'scrape', label: 'scrape' },
  { id: 'rag:read', label: 'rag:read' },
  { id: 'rag:write', label: 'rag:write' },
  { id: 'openai', label: 'openai' },
  { id: 'a2a', label: 'a2a' },
  { id: 'agui', label: 'agui' },
  { id: 'admin', label: 'admin' },
];

const inputCls =
  'w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-3 py-2 !text-xs text-black/80 dark:text-white/80 placeholder:text-black/40 dark:placeholder:text-white/40 focus-visible:outline-none focus-visible:border-light-300 dark:focus-visible:border-dark-300';

const ApiKeys = (_props: { fields?: any; values?: any }) => {
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);

  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>([
    'search',
    'scrape',
    'rag:read',
    'rag:write',
    'openai',
    'a2a',
    'agui',
  ]);
  const [rateLimitRpm, setRateLimitRpm] = useState(60);
  const [expiresInDays, setExpiresInDays] = useState('');

  const [newToken, setNewToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const origin =
    typeof window !== 'undefined'
      ? window.location.origin
      : 'https://search.example.com';

  const loadKeys = async (allFlag = showAll) => {
    try {
      const res = await fetch(`/api/keys${allFlag ? '?all=true' : ''}`);
      if (!res.ok) throw new Error('Failed to load API keys');
      const data = await res.json();
      setKeys(data.keys || []);
      setIsAdmin(Boolean(data.isAdmin));
    } catch (err: any) {
      toast.error(err?.message || 'Failed to load API keys.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadKeys(showAll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showAll]);

  const toggleScope = (scope: string) => {
    setScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  };

  const handleCreate = async () => {
    if (!name.trim()) {
      toast.error('Enter a key name.');
      return;
    }
    if (scopes.length === 0) {
      toast.error('Select at least one scope.');
      return;
    }
    setCreating(true);
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          scopes,
          rateLimitRpm: Number(rateLimitRpm) || 60,
          expiresInDays: expiresInDays ? Number(expiresInDays) : null,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Create failed');
      setNewToken(json.token);
      setName('');
      setExpiresInDays('');
      await loadKeys(showAll);
      toast.success('API key created. Copy it now—it will not be shown again.');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to create API key.');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id: string, hard = false) => {
    try {
      const res = await fetch(`/api/keys/${id}${hard ? '?hard=true' : ''}`, {
        method: 'DELETE',
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed');
      await loadKeys(showAll);
      toast.success(hard ? 'API key deleted.' : 'API key revoked.');
    } catch (err: any) {
      toast.error(err?.message || 'Action failed.');
    }
  };

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        af_rsch: {
          url: `${origin}/api/mcp`,
          headers: {
            Authorization: `Bearer ${newToken || 'af_rsch_live_YOUR_API_KEY'}`,
          },
        },
      },
    },
    null,
    2,
  );

  const copyText = (text: string, which: 'token' | 'snippet') => {
    navigator.clipboard.writeText(text);
    if (which === 'token') {
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2000);
    } else {
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center p-10 text-xs text-black/50 dark:text-white/50">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading API keys...
      </div>
    );
  }

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
      {/* Mint New Key */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-4 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-sky-500" />
          <div>
            <h4 className="text-sm font-medium text-black dark:text-white">
              API Keys &amp; MCP Server Access
            </h4>
            <p className="text-[11px] text-black/50 dark:text-white/50">
              Create scoped keys for the stateless MCP server (
              <code>/api/mcp</code>) and programmatic search/RAG APIs.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Key Name
            </label>
            <input
              className={inputCls}
              placeholder="coding-agent"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Rate Limit (req / min)
            </label>
            <input
              className={inputCls}
              type="number"
              min={1}
              max={6000}
              value={rateLimitRpm}
              onChange={(e) => setRateLimitRpm(Number(e.target.value) || 60)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Expires In Days (optional)
            </label>
            <input
              className={inputCls}
              type="number"
              min={1}
              placeholder="Never"
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
            />
          </div>
        </div>

        <div>
          <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1.5">
            Scopes
          </label>
          <div className="flex flex-wrap gap-2">
            {ALL_SCOPES.filter((s) => isAdmin || s.id !== 'admin').map((s) => {
              const active = scopes.includes(s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => toggleScope(s.id)}
                  className={`px-2.5 py-1 rounded-md text-[11px] border transition ${
                    active
                      ? 'bg-sky-500 text-white border-sky-500'
                      : 'border-light-200 dark:border-dark-200 text-black/70 dark:text-white/70 hover:bg-light-200 dark:hover:bg-dark-200'
                  }`}
                >
                  {s.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            disabled={creating}
            onClick={handleCreate}
            className="px-4 py-2 rounded-lg text-xs bg-sky-500 text-white font-medium disabled:opacity-70 flex items-center gap-1.5"
          >
            {creating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            Create API Key
          </button>
        </div>

        {newToken && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 space-y-1.5">
            <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
              One-Time API Key (copy now—cannot be viewed again):
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-xs break-all bg-light-primary dark:bg-dark-primary px-2.5 py-1.5 rounded border border-light-200 dark:border-dark-200">
                {newToken}
              </code>
              <button
                type="button"
                onClick={() => copyText(newToken, 'token')}
                className="shrink-0 px-2.5 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 flex items-center gap-1"
              >
                {copiedToken ? <Check size={13} /> : <Copy size={13} />}
                Copy
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Existing Keys */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-3 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-medium text-black dark:text-white">
            Existing Keys ({keys.length})
          </h4>
          {isAdmin && (
            <label className="flex items-center gap-1.5 text-[11px] text-black/60 dark:text-white/60 cursor-pointer">
              <input
                type="checkbox"
                checked={showAll}
                onChange={(e) => setShowAll(e.target.checked)}
              />
              Show all users&apos; keys
            </label>
          )}
        </div>

        {keys.length === 0 ? (
          <p className="text-xs text-black/50 dark:text-white/50">
            No API keys yet.
          </p>
        ) : (
          <div className="space-y-2">
            {keys.map((k) => (
              <div
                key={k.id}
                className="rounded-lg border border-light-200 dark:border-dark-200 p-3 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-medium text-black dark:text-white">
                      {k.name}
                    </span>
                    <code className="text-[11px] text-black/60 dark:text-white/60">
                      {k.keyPrefix}...
                    </code>
                    {k.revokedAt && (
                      <span className="px-1.5 py-0.5 rounded bg-red-500/15 text-red-500 text-[10px]">
                        revoked
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {k.scopes.map((s) => (
                      <span
                        key={s}
                        className="px-1.5 py-0.5 rounded bg-light-200 dark:bg-dark-200 text-[10px]"
                      >
                        {s}
                      </span>
                    ))}
                    <span className="text-[10px] text-black/50 dark:text-white/50 ml-1">
                      {k.rateLimitRpm} rpm
                      {k.lastUsedAt
                        ? ` · last used ${new Date(k.lastUsedAt).toLocaleDateString()}`
                        : ''}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {!k.revokedAt && (
                    <button
                      type="button"
                      onClick={() => handleRevoke(k.id, false)}
                      className="px-2.5 py-1 rounded-md text-[11px] border border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10"
                    >
                      Revoke
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleRevoke(k.id, true)}
                    title="Delete key"
                    className="p-1.5 rounded-md text-red-500 hover:bg-red-500/10"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Ready-to-Paste MCP Client Config */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-2.5 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <div>
            <h4 className="text-sm font-medium text-black dark:text-white">
              MCP Client Configuration
            </h4>
            <p className="text-[11px] text-black/50 dark:text-white/50">
              Stateless Streamable HTTP endpoint compatible with Claude,
              Cursor, Windsurf, and OpenAI MCP clients.
            </p>
          </div>
          <button
            type="button"
            onClick={() => copyText(mcpSnippet, 'snippet')}
            className="px-2.5 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 flex items-center gap-1"
          >
            {copiedSnippet ? <Check size={13} /> : <Copy size={13} />}
            Copy JSON
          </button>
        </div>
        <pre className="text-[11px] p-3 rounded-lg bg-light-secondary dark:bg-dark-secondary border border-light-200 dark:border-dark-200 overflow-x-auto text-black/80 dark:text-white/80">
          {mcpSnippet}
        </pre>
      </section>

      {/* Native Android Companion App */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/10 border border-sky-500/20 text-sky-500">
            <Smartphone size={18} />
          </div>
          <div>
            <h4 className="text-sm font-medium text-black dark:text-white">
              Android Native Client (AG-UI + A2UI)
            </h4>
            <p className="text-[11px] text-black/55 dark:text-white/55 mt-0.5">
              Download the signed Android APK, then enter{' '}
              <code className="text-sky-600 dark:text-sky-400">{origin}</code>{' '}
              and a scoped API key (<code>agui</code>, <code>search</code>,{' '}
              <code>rag:read</code>, <code>rag:write</code>) in the app&apos;s Settings tab.
            </p>
          </div>
        </div>
        <a
          href="/api/downloads/android"
          className="shrink-0 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-sky-500 text-white hover:opacity-90 transition"
        >
          <Download size={14} />
          Download APK
        </a>
      </section>
    </div>
  );
};

export default ApiKeys;
