'use client';

import { useEffect, useState } from 'react';
import { Loader2, Plug, Plus, Trash2 } from 'lucide-react';
import { Switch } from '@headlessui/react';
import { toast } from 'sonner';

type McpServerItem = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  authHeaderName: string;
  authHeader: string;
  hasAuthHeader: boolean;
  allowedTools: string[];
  allowedGroups: string[];
  timeoutMs: number;
};

const inputCls =
  'w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-3 py-2 !text-xs text-black/80 dark:text-white/80 placeholder:text-black/40 dark:placeholder:text-white/40 focus-visible:outline-none focus-visible:border-light-300 dark:focus-visible:border-dark-300';

const ExternalMcp = (_props: { fields?: any; values?: any }) => {
  const [servers, setServers] = useState<McpServerItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [authHeaderName, setAuthHeaderName] = useState('Authorization');
  const [authHeader, setAuthHeader] = useState('');
  const [allowedTools, setAllowedTools] = useState('');
  const [allowedGroups, setAllowedGroups] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(10000);

  const load = async () => {
    try {
      const res = await fetch('/api/admin/mcp-servers');
      if (!res.ok) throw new Error('Forbidden');
      const data = await res.json();
      setServers(data.servers || []);
    } catch {
      toast.error('Failed to load external MCP servers.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleAdd = async () => {
    if (!name.trim() || !url.trim()) {
      toast.error('Enter both server name and Streamable HTTP URL.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/admin/mcp-servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          url,
          authHeaderName,
          authHeader,
          allowedTools,
          allowedGroups,
          timeoutMs,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to add server');
      setName('');
      setUrl('');
      setAuthHeader('');
      setAllowedTools('');
      setAllowedGroups('');
      await load();
      toast.success(`Added external MCP server "${json.server.name}".`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to add MCP server.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (srv: McpServerItem, enabled: boolean) => {
    try {
      const res = await fetch(`/api/admin/mcp-servers/${srv.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw new Error('Update failed');
      await load();
    } catch {
      toast.error('Failed to toggle server.');
    }
  };

  const handleTest = async (srv: McpServerItem) => {
    setTestingId(srv.id);
    try {
      const res = await fetch('/api/admin/mcp-servers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: srv.id,
          url: srv.url,
          authHeaderName: srv.authHeaderName,
          authHeader: srv.authHeader,
          timeoutMs: srv.timeoutMs,
        }),
      });
      const json = await res.json();
      if (json.ok) {
        toast.success(
          `Connected (${json.latencyMs}ms): ${(json.tools || []).length} tools discovered.`,
        );
      } else {
        toast.error(json.error || 'MCP test failed.');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Test request failed.');
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const res = await fetch(`/api/admin/mcp-servers/${id}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Delete failed');
      await load();
      toast.success('External MCP server removed.');
    } catch {
      toast.error('Failed to delete MCP server.');
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center p-10 text-xs text-black/50 dark:text-white/50">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading external MCP sources...
      </div>
    );
  }

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-4 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center gap-2">
          <Plug className="h-4 w-4 text-sky-500" />
          <div>
            <h4 className="text-sm font-medium text-black dark:text-white">
              External MCP Sources (Client Mode)
            </h4>
            <p className="text-[11px] text-black/50 dark:text-white/50">
              Register Streamable HTTP MCP servers so af-rsch&apos;s researcher can
              query them fail-open alongside Web and Research KB.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Server Name
            </label>
            <input
              className={inputCls}
              placeholder="wiki-mcp"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Streamable HTTP Endpoint URL
            </label>
            <input
              className={inputCls}
              placeholder="https://mcp.example.com/mcp"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Auth Header Name
            </label>
            <input
              className={inputCls}
              value={authHeaderName}
              onChange={(e) => setAuthHeaderName(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Auth Header Value (encrypted at rest)
            </label>
            <input
              className={inputCls}
              type="password"
              autoComplete="off"
              placeholder="Bearer ..."
              value={authHeader}
              onChange={(e) => setAuthHeader(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Tool Allowlist (optional, comma-separated)
            </label>
            <input
              className={inputCls}
              placeholder="wiki_search, notes_query"
              value={allowedTools}
              onChange={(e) => setAllowedTools(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Allowed OIDC Groups (optional, empty = all users)
            </label>
            <input
              className={inputCls}
              placeholder="engineering, admins"
              value={allowedGroups}
              onChange={(e) => setAllowedGroups(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
              Timeout (ms)
            </label>
            <input
              className={inputCls}
              type="number"
              min={1000}
              max={60000}
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(Number(e.target.value) || 10000)}
            />
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            disabled={saving}
            onClick={handleAdd}
            className="px-4 py-2 rounded-lg text-xs bg-sky-500 text-white font-medium disabled:opacity-70 flex items-center gap-1.5"
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            Add MCP Source
          </button>
        </div>
      </section>

      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-3 dark:border-dark-200 dark:bg-dark-primary/80">
        <h4 className="text-sm font-medium text-black dark:text-white">
          Registered MCP Sources ({servers.length})
        </h4>
        {servers.length === 0 ? (
          <p className="text-xs text-black/50 dark:text-white/50">
            No external MCP servers configured yet.
          </p>
        ) : (
          <div className="space-y-2">
            {servers.map((srv) => (
              <div
                key={srv.id}
                className="rounded-lg border border-light-200 dark:border-dark-200 p-3 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-black dark:text-white">
                      {srv.name}
                    </span>
                    <span className="text-[11px] text-black/50 dark:text-white/50 truncate">
                      {srv.url}
                    </span>
                  </div>
                  <div className="text-[10px] text-black/50 dark:text-white/50">
                    timeout {srv.timeoutMs}ms
                    {srv.allowedTools.length > 0
                      ? ` · tools: ${srv.allowedTools.join(', ')}`
                      : ' · tools: auto'}
                    {srv.allowedGroups.length > 0
                      ? ` · groups: ${srv.allowedGroups.join(', ')}`
                      : ' · groups: all'}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Switch
                    checked={srv.enabled}
                    onChange={(enabled) => handleToggle(srv, enabled)}
                    className="group relative flex h-5 w-10 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-white/10 p-0.5 transition-colors data-[checked]:bg-sky-500"
                  >
                    <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-white shadow transition group-data-[checked]:translate-x-5" />
                  </Switch>
                  <button
                    type="button"
                    disabled={testingId === srv.id}
                    onClick={() => handleTest(srv)}
                    className="px-2.5 py-1 rounded-md text-[11px] border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 flex items-center gap-1"
                  >
                    {testingId === srv.id && (
                      <Loader2 size={11} className="animate-spin" />
                    )}
                    Test
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDelete(srv.id)}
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
    </div>
  );
};

export default ExternalMcp;
