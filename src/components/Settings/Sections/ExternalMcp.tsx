'use client';

import React, { useEffect, useState } from 'react';
import {
  Check,
  Loader2,
  Lock,
  Pencil,
  Play,
  Plus,
  Shield,
  Trash2,
  User,
  Wrench,
} from 'lucide-react';
import { toast } from 'sonner';
import { Switch as HeadlessSwitch } from '@headlessui/react';

const ToggleSwitch = ({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) => (
  <HeadlessSwitch
    checked={checked}
    onChange={onChange}
    className="group relative flex h-4 w-7 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-af-light-primary/10 p-0.5 duration-200 ease-in-out focus:outline-none transition-colors data-[checked]:bg-af-accent-500 dark:data-[checked]:bg-af-accent-500"
  >
    <span
      aria-hidden="true"
      className="pointer-events-none inline-block size-3 translate-x-[1px] group-data-[checked]:translate-x-3 rounded-full bg-af-light-primary shadow-lg ring-0 transition duration-200 ease-in-out"
    />
  </HeadlessSwitch>
);

type McpServerScope = 'global_required' | 'global_optional' | 'user';

type McpDiscoveredTool = {
  name: string;
  description?: string;
  isReadOnly: boolean;
};

type McpServerItem = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  scope: McpServerScope;
  defaultEnabled: boolean;
  userDefaultEnabled: boolean | null;
  effectiveDefault: boolean;
  authHeaderName: string;
  hasAuthHeader: boolean;
  allowedTools: string[];
  allowedGroups: string[];
  timeoutMs: number;
  isOwner: boolean;
  canEdit: boolean;
};

const toNames = (value: string) =>
  value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

const notifyMcpChanged = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('af-rsch:mcp-servers-changed'));
  }
};

const ExternalMcp = (_props: { fields?: any; values?: any }) => {
  const [servers, setServers] = useState<McpServerItem[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  // Without a signed-in user there is no personal choice to store.
  const [hasUser, setHasUser] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testingNew, setTestingNew] = useState(false);

  // Add form state
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [scope, setScope] = useState<McpServerScope>('user');
  const [authHeaderName, setAuthHeaderName] = useState('Authorization');
  const [authHeader, setAuthHeader] = useState('');
  const [allowedTools, setAllowedTools] = useState<string[]>([]);
  const [allowedGroups, setAllowedGroups] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(10000);
  const [defaultEnabled, setDefaultEnabled] = useState(false);
  const [newDiscoveredTools, setNewDiscoveredTools] = useState<
    McpDiscoveredTool[]
  >([]);

  // Inline tool picker state for existing servers
  const [editingToolsId, setEditingToolsId] = useState<string | null>(null);
  const [discoveredByServer, setDiscoveredByServer] = useState<
    Record<string, McpDiscoveredTool[]>
  >({});
  const [selectedToolsDraft, setSelectedToolsDraft] = useState<string[]>([]);
  const [savingToolsId, setSavingToolsId] = useState<string | null>(null);

  // Inline server config edit state
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editScope, setEditScope] = useState<McpServerScope>('global_optional');
  const [editAuthHeaderName, setEditAuthHeaderName] = useState('Authorization');
  const [editAuthHeader, setEditAuthHeader] = useState('');
  const [editAllowedGroups, setEditAllowedGroups] = useState('');
  const [editTimeoutMs, setEditTimeoutMs] = useState(10000);
  const [savingEditId, setSavingEditId] = useState<string | null>(null);

  const startEditServer = (srv: McpServerItem) => {
    setEditingServerId(srv.id);
    setEditName(srv.name);
    setEditUrl(srv.url);
    setEditScope(srv.scope);
    setEditAuthHeaderName(srv.authHeaderName || 'Authorization');
    setEditAuthHeader('');
    setEditAllowedGroups((srv.allowedGroups || []).join(', '));
    setEditTimeoutMs(srv.timeoutMs || 10000);
  };

  const handleSaveEdit = async (srv: McpServerItem) => {
    if (!editName.trim() || !editUrl.trim()) {
      toast.error('Name and URL are required');
      return;
    }
    setSavingEditId(srv.id);
    try {
      const patch: Record<string, any> = {
        name: editName.trim(),
        url: editUrl.trim(),
        authHeaderName: editAuthHeaderName.trim() || 'Authorization',
        timeoutMs: editTimeoutMs,
      };
      if (editAuthHeader.trim()) {
        patch.authHeaderValue = editAuthHeader.trim();
      }
      if (isAdmin && srv.scope !== 'user') {
        patch.scope = editScope;
        patch.allowedGroups = toNames(editAllowedGroups);
      }
      await handlePatch(srv, patch, `Updated ${editName.trim()}`);
      setEditingServerId(null);
    } finally {
      setSavingEditId(null);
    }
  };

  const load = async () => {
    setLoading(true);
    try {
      const [res, sessionRes] = await Promise.all([
        fetch('/api/mcp-servers'),
        fetch('/api/auth/session', { cache: 'no-store' }),
      ]);
      if (!res.ok || !sessionRes.ok) {
        throw new Error('Failed to load external MCP servers');
      }
      const data = await res.json();
      const session = await sessionRes.json();
      setServers(data.items || []);
      const adminFlag = Boolean(
        session.openDev || session.actor?.roles?.includes('admin'),
      );
      setIsAdmin(adminFlag);
      setHasUser(Boolean(session.actor?.subject));
      if (!adminFlag) {
        setScope('user');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Failed to load MCP servers');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleTestNew = async () => {
    if (!url.trim()) {
      toast.error('Enter a Streamable HTTP URL first');
      return;
    }
    setTestingNew(true);
    try {
      const res = await fetch('/api/mcp-servers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: url.trim(),
          authHeaderName: authHeaderName.trim() || 'Authorization',
          authHeaderValue: authHeader,
          timeoutMs,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json?.message || 'Connection test failed');
      }
      const tools: McpDiscoveredTool[] = Array.isArray(json.tools)
        ? json.tools
        : [];
      setNewDiscoveredTools(tools);
      // Pre-select read-only tools by default
      const readOnlyNames = tools.filter((t) => t.isReadOnly).map((t) => t.name);
      setAllowedTools(readOnlyNames);
      toast.success(
        `Connected — ${tools.length} tools found (${readOnlyNames.length} read-only pre-selected)`,
      );
    } catch (err: any) {
      toast.error(err?.message || 'MCP test failed');
    } finally {
      setTestingNew(false);
    }
  };

  const handleAdd = async () => {
    if (!name.trim() || !url.trim()) {
      toast.error('Name and URL are required');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/mcp-servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          url: url.trim(),
          scope: isAdmin ? scope : 'user',
          authHeaderName: authHeaderName.trim() || 'Authorization',
          authHeaderValue: authHeader,
          allowedTools,
          allowedGroups:
            isAdmin && scope !== 'user' ? toNames(allowedGroups) : [],
          timeoutMs,
          defaultEnabled:
            scope === 'global_required' ? true : defaultEnabled,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.message || 'Failed to add MCP server');
      toast.success('MCP server added');
      setName('');
      setUrl('');
      setAuthHeader('');
      setAllowedTools([]);
      setAllowedGroups('');
      setDefaultEnabled(false);
      setNewDiscoveredTools([]);
      await load();
      notifyMcpChanged();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to add MCP server');
    } finally {
      setSaving(false);
    }
  };

  const handlePatch = async (
    srv: McpServerItem,
    patch: Record<string, any>,
    successMsg?: string,
  ) => {
    try {
      const res = await fetch(`/api/mcp-servers/${srv.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.message || 'Failed to update server');
      if (successMsg) toast.success(successMsg);
      await load();
      notifyMcpChanged();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to update MCP server');
    }
  };

  const handleTestExisting = async (srv: McpServerItem) => {
    setTestingId(srv.id);
    try {
      const res = await fetch('/api/mcp-servers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: srv.id }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json?.message || 'Connection test failed');
      }
      const tools: McpDiscoveredTool[] = Array.isArray(json.tools)
        ? json.tools
        : [];
      setDiscoveredByServer((prev) => ({ ...prev, [srv.id]: tools }));
      setEditingToolsId(srv.id);
      setSelectedToolsDraft(
        srv.allowedTools.length > 0
          ? srv.allowedTools
          : tools.filter((t) => t.isReadOnly).map((t) => t.name),
      );
      toast.success(
        `${srv.name} connected (${tools.length} tools)`,
      );
    } catch (err: any) {
      toast.error(err?.message || 'MCP test failed');
    } finally {
      setTestingId(null);
    }
  };

  const handleSaveTools = async (srv: McpServerItem) => {
    setSavingToolsId(srv.id);
    try {
      await handlePatch(
        srv,
        { allowedTools: selectedToolsDraft },
        `Saved ${selectedToolsDraft.length} allowed tools for ${srv.name}`,
      );
      setEditingToolsId(null);
    } finally {
      setSavingToolsId(null);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const res = await fetch(`/api/mcp-servers/${id}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete MCP server');
      toast.success('MCP server removed');
      await load();
      notifyMcpChanged();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to delete MCP server');
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 py-6">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading external MCP servers...
      </div>
    );
  }

  const orgServers = servers.filter((s) => s.scope !== 'user');
  const personalServers = servers.filter((s) => s.scope === 'user');

  const renderServerCard = (srv: McpServerItem) => {
    const discovered = discoveredByServer[srv.id] || [];
    const isEditingTools = editingToolsId === srv.id;
    const isRequired = srv.scope === 'global_required';

    return (
      <div
        key={srv.id}
        className="rounded-lg border border-light-200 dark:border-dark-200 p-3 space-y-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-xs font-medium text-af-dark-primary dark:text-af-light-primary truncate">
                {srv.name}
              </p>
              {srv.scope === 'global_required' && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-af-status-warning/15 text-af-status-warning dark:text-af-status-warning text-xs font-medium">
                  <Lock className="w-2.5 h-2.5" />
                  Required
                </span>
              )}
              {srv.scope === 'global_optional' && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500 text-xs font-medium">
                  <Shield className="w-2.5 h-2.5" />
                  Org Optional
                </span>
              )}
              {srv.scope === 'user' && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-af-status-success/15 text-af-status-success dark:text-af-status-success text-xs font-medium">
                  <User className="w-2.5 h-2.5" />
                  Personal
                </span>
              )}
            </div>
            {srv.canEdit && srv.url && (
              <p className="text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 truncate mt-0.5">
                {srv.url}
              </p>
            )}
            <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50 mt-0.5">
              Tools:{' '}
              {srv.allowedTools.length > 0
                ? `${srv.allowedTools.length} selected (${srv.allowedTools.slice(0, 3).join(', ')}${srv.allowedTools.length > 3 ? '…' : ''})`
                : 'auto (read-only)'}
              {srv.canEdit ? ` · Timeout: ${srv.timeoutMs}ms` : ''}
              {isAdmin && srv.scope !== 'user'
                ? ` · Groups: ${srv.allowedGroups.join(', ') || 'all'}`
                : ''}
            </p>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            {srv.scope === 'global_optional' && (
              <label className="flex items-center gap-1.5 text-xs text-af-dark-primary/70 dark:text-af-light-primary/70">
                <span>Default on</span>
                <ToggleSwitch
                  checked={srv.effectiveDefault}
                  onChange={(checked: boolean) =>
                    handlePatch(
                      srv,
                      hasUser
                        ? { userDefaultEnabled: checked }
                        : { defaultEnabled: checked },
                    )
                  }
                />
              </label>
            )}

            {srv.scope === 'user' && srv.canEdit && (
              <label className="flex items-center gap-1.5 text-xs text-af-dark-primary/70 dark:text-af-light-primary/70">
                <span>Default on</span>
                <ToggleSwitch
                  checked={srv.defaultEnabled}
                  onChange={(checked: boolean) =>
                    handlePatch(srv, { defaultEnabled: checked })
                  }
                />
              </label>
            )}

            {srv.canEdit && (
              <>
                <label className="flex items-center gap-1.5 text-xs text-af-dark-primary/70 dark:text-af-light-primary/70">
                  <span>Active</span>
                  <ToggleSwitch
                    checked={srv.enabled}
                    onChange={(enabled: boolean) => handlePatch(srv, { enabled })}
                  />
                </label>
                <button
                  type="button"
                  onClick={() =>
                    editingServerId === srv.id
                      ? setEditingServerId(null)
                      : startEditServer(srv)
                  }
                  className="px-2 py-1 rounded border border-light-200 dark:border-dark-200 text-xs inline-flex items-center gap-1 hover:bg-light-200 dark:hover:bg-dark-200"
                  title="Edit MCP server"
                >
                  <Pencil className="w-3 h-3" />
                  Edit
                </button>
                <button
                  type="button"
                  disabled={testingId === srv.id}
                  onClick={() => handleTestExisting(srv)}
                  className="px-2 py-1 rounded border border-light-200 dark:border-dark-200 text-xs inline-flex items-center gap-1 hover:bg-light-200 dark:hover:bg-dark-200"
                >
                  {testingId === srv.id ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Wrench className="w-3 h-3" />
                  )}
                  Test & Tools
                </button>
                <button
                  type="button"
                  onClick={() => handleDelete(srv.id)}
                  className="p-1.5 rounded text-af-status-error hover:bg-af-status-error/10"
                  title="Delete MCP server"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        </div>

        {editingServerId === srv.id && (
          <div className="pt-2 border-t border-light-200 dark:border-dark-200 space-y-2.5">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              <div>
                <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                  Name
                </label>
                <input
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
                />
              </div>
              <div>
                <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                  Streamable HTTP URL
                </label>
                <input
                  value={editUrl}
                  onChange={(e) => setEditUrl(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
                />
              </div>
              <div>
                <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                  Auth Header Name
                </label>
                <input
                  value={editAuthHeaderName}
                  onChange={(e) => setEditAuthHeaderName(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
                />
              </div>
              <div>
                <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                  Auth Header Value (leave blank to keep existing)
                </label>
                <input
                  type="password"
                  value={editAuthHeader}
                  onChange={(e) => setEditAuthHeader(e.target.value)}
                  placeholder={srv.hasAuthHeader ? '•••••••• (unchanged)' : 'Bearer ...'}
                  className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
                />
              </div>
              <div>
                <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                  Timeout (ms)
                </label>
                <input
                  type="number"
                  min={1000}
                  max={60000}
                  value={editTimeoutMs}
                  onChange={(e) =>
                    setEditTimeoutMs(Number(e.target.value) || 10000)
                  }
                  className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
                />
              </div>
              {isAdmin && srv.scope !== 'user' && (
                <>
                  <div>
                    <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                      Scope / Tier
                    </label>
                    <select
                      value={editScope}
                      onChange={(e) =>
                        setEditScope(e.target.value as McpServerScope)
                      }
                      className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
                    >
                      <option value="global_required">
                        Global Required (all users)
                      </option>
                      <option value="global_optional">
                        Global Optional (user opt-in)
                      </option>
                    </select>
                  </div>
                  <div className="md:col-span-2">
                    <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                      Allowed OIDC Groups (comma-separated, empty = all)
                    </label>
                    <input
                      value={editAllowedGroups}
                      onChange={(e) => setEditAllowedGroups(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
                    />
                  </div>
                </>
              )}
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingServerId(null)}
                className="px-2.5 py-1 rounded text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 hover:bg-light-200 dark:hover:bg-dark-200"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingEditId === srv.id}
                onClick={() => handleSaveEdit(srv)}
                className="px-2.5 py-1 rounded bg-af-accent-500 text-af-light-primary text-xs font-medium inline-flex items-center gap-1 hover:bg-af-accent-600 disabled:opacity-50"
              >
                {savingEditId === srv.id ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Check className="w-3 h-3" />
                )}
                Save Changes
              </button>
            </div>
          </div>
        )}

        {isEditingTools && discovered.length > 0 && (
          <div className="pt-2 border-t border-light-200 dark:border-dark-200 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-af-dark-primary/80 dark:text-af-light-primary/80">
                Select Allowed Tools ({selectedToolsDraft.length}/
                {discovered.length})
              </span>
              <div className="flex items-center gap-2 text-xs">
                <button
                  type="button"
                  className="text-af-accent-500 hover:underline"
                  onClick={() =>
                    setSelectedToolsDraft(
                      discovered.filter((t) => t.isReadOnly).map((t) => t.name),
                    )
                  }
                >
                  Read-only only
                </button>
                <button
                  type="button"
                  className="text-af-accent-500 hover:underline"
                  onClick={() =>
                    setSelectedToolsDraft(discovered.map((t) => t.name))
                  }
                >
                  All
                </button>
                <button
                  type="button"
                  className="text-af-dark-primary/50 dark:text-af-light-primary/50 hover:underline"
                  onClick={() => setSelectedToolsDraft([])}
                >
                  None (auto)
                </button>
              </div>
            </div>
            <div className="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 pr-1">
              {discovered.map((tool) => {
                const checked = selectedToolsDraft.includes(tool.name);
                return (
                  <label
                    key={tool.name}
                    className="flex items-start gap-2 p-1.5 rounded border border-light-200 dark:border-dark-200 hover:bg-light-200/50 dark:hover:bg-dark-200/50 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedToolsDraft([
                            ...selectedToolsDraft,
                            tool.name,
                          ]);
                        } else {
                          setSelectedToolsDraft(
                            selectedToolsDraft.filter((n) => n !== tool.name),
                          );
                        }
                      }}
                      className="mt-0.5 rounded"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-mono text-af-dark-primary/90 dark:text-af-light-primary/90 truncate">
                          {tool.name}
                        </span>
                        <span
                          className={`px-1 py-0.2 rounded text-xs font-medium shrink-0 ${
                            tool.isReadOnly
                              ? 'bg-af-status-success/15 text-af-status-success dark:text-af-status-success'
                              : 'bg-af-status-warning/15 text-af-status-warning dark:text-af-status-warning'
                          }`}
                        >
                          {tool.isReadOnly ? 'read' : 'write'}
                        </span>
                      </div>
                      {tool.description && (
                        <p className="text-xs text-af-dark-primary/55 dark:text-af-light-primary/55 line-clamp-1">
                          {tool.description}
                        </p>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingToolsId(null)}
                className="px-2.5 py-1 rounded text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 hover:bg-light-200 dark:hover:bg-dark-200"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingToolsId === srv.id}
                onClick={() => handleSaveTools(srv)}
                className="px-2.5 py-1 rounded bg-af-accent-500 text-af-light-primary text-xs font-medium inline-flex items-center gap-1 hover:bg-af-accent-600 disabled:opacity-50"
              >
                {savingToolsId === srv.id ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Check className="w-3 h-3" />
                )}
                Save Allowed Tools
              </button>
            </div>
          </div>
        )}

        {isRequired && !srv.canEdit && (
          <p className="text-xs text-af-dark-primary/45 dark:text-af-light-primary/45">
            Automatically attached to all research threads by your administrator.
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="flex-1 space-y-6 overflow-y-auto py-6 px-6">
      <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 p-4 space-y-3">
        <div>
          <p className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
            Add External MCP Server
          </p>
          <p className="text-xs text-af-dark-primary/60 dark:text-af-light-primary/60">
            Connect any Streamable HTTP MCP server. Test first to inspect and
            pick individual tools (read-only tools are pre-selected by default).
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
              Name
            </label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Hevy, Team Wiki, Jira"
              className="w-full px-3 py-2 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
            />
          </div>

          <div>
            <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
              Streamable HTTP URL
            </label>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://mcp.example.com/mcp"
              className="w-full px-3 py-2 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
            />
          </div>

          {isAdmin && (
            <div>
              <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                Scope / Tier
              </label>
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as McpServerScope)}
                className="w-full px-3 py-2 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
              >
                <option value="global_required">
                  Global Required (always on for all users)
                </option>
                <option value="global_optional">
                  Global Optional (users can toggle per thread)
                </option>
                <option value="user">Personal (only visible to me)</option>
              </select>
            </div>
          )}

          <div>
            <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
              Timeout (ms)
            </label>
            <input
              type="number"
              min={1000}
              max={60000}
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(Number(e.target.value) || 10000)}
              className="w-full px-3 py-2 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
            />
          </div>

          <div>
            <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
              Auth Header Name
            </label>
            <input
              value={authHeaderName}
              onChange={(e) => setAuthHeaderName(e.target.value)}
              placeholder="Authorization"
              className="w-full px-3 py-2 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
            />
          </div>

          <div>
            <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
              Auth Header Value (encrypted at rest)
            </label>
            <input
              type="password"
              value={authHeader}
              onChange={(e) => setAuthHeader(e.target.value)}
              placeholder="Bearer ..."
              className="w-full px-3 py-2 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
            />
          </div>

          {isAdmin && scope !== 'user' && (
            <div>
              <label className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 block mb-1">
                Allowed OIDC Groups (optional, comma-separated)
              </label>
              <input
                value={allowedGroups}
                onChange={(e) => setAllowedGroups(e.target.value)}
                placeholder="empty = all authenticated users"
                className="w-full px-3 py-2 text-xs rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary"
              />
            </div>
          )}

          {scope !== 'global_required' && (
            <div className="flex items-center justify-between rounded-lg border border-light-200 dark:border-dark-200 px-3 py-2">
              <div>
                <p className="text-xs text-af-dark-primary/80 dark:text-af-light-primary/80">
                  Enable by default on new threads
                </p>
                <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                  Leave off for domain-specific tools you attach per thread.
                </p>
              </div>
              <ToggleSwitch
                checked={defaultEnabled}
                onChange={(checked: boolean) => setDefaultEnabled(checked)}
              />
            </div>
          )}
        </div>

        {newDiscoveredTools.length > 0 && (
          <div className="pt-2 border-t border-light-200 dark:border-dark-200 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-af-dark-primary/80 dark:text-af-light-primary/80">
                Discovered Tools ({allowedTools.length}/
                {newDiscoveredTools.length} selected)
              </span>
              <div className="flex items-center gap-2 text-xs">
                <button
                  type="button"
                  className="text-af-accent-500 hover:underline"
                  onClick={() =>
                    setAllowedTools(
                      newDiscoveredTools
                        .filter((t) => t.isReadOnly)
                        .map((t) => t.name),
                    )
                  }
                >
                  Read-only only
                </button>
                <button
                  type="button"
                  className="text-af-accent-500 hover:underline"
                  onClick={() =>
                    setAllowedTools(newDiscoveredTools.map((t) => t.name))
                  }
                >
                  All
                </button>
              </div>
            </div>
            <div className="max-h-40 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {newDiscoveredTools.map((tool) => {
                const checked = allowedTools.includes(tool.name);
                return (
                  <label
                    key={tool.name}
                    className="flex items-start gap-2 p-1.5 rounded border border-light-200 dark:border-dark-200 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setAllowedTools([...allowedTools, tool.name]);
                        } else {
                          setAllowedTools(
                            allowedTools.filter((n) => n !== tool.name),
                          );
                        }
                      }}
                      className="mt-0.5 rounded"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-mono truncate">
                          {tool.name}
                        </span>
                        <span
                          className={`px-1 rounded text-xs font-medium shrink-0 ${
                            tool.isReadOnly
                              ? 'bg-af-status-success/15 text-af-status-success dark:text-af-status-success'
                              : 'bg-af-status-warning/15 text-af-status-warning dark:text-af-status-warning'
                          }`}
                        >
                          {tool.isReadOnly ? 'read' : 'write'}
                        </span>
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            disabled={testingNew || !url.trim()}
            onClick={handleTestNew}
            className="px-3 py-2 rounded-lg border border-light-200 dark:border-dark-200 text-xs font-medium inline-flex items-center gap-1.5 hover:bg-light-200 dark:hover:bg-dark-200 disabled:opacity-50"
          >
            {testingNew ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            Test & Discover Tools
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleAdd}
            className="px-3 py-2 rounded-lg bg-af-accent-500 text-af-light-primary text-xs font-medium inline-flex items-center gap-1.5 hover:bg-af-accent-600 disabled:opacity-50"
          >
            {saving ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Plus className="w-3.5 h-3.5" />
            )}
            Add MCP Server
          </button>
        </div>
      </div>

      {orgServers.length > 0 && (
        <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 p-4 space-y-3">
          <p className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
            Organization MCP Servers ({orgServers.length})
          </p>
          <div className="space-y-2">{orgServers.map(renderServerCard)}</div>
        </div>
      )}

      <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 p-4 space-y-3">
        <p className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
          My Personal MCP Servers ({personalServers.length})
        </p>
        {personalServers.length === 0 ? (
          <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
            No personal MCP servers registered yet. Add one above to attach it
            per thread from the Sources menu.
          </p>
        ) : (
          <div className="space-y-2">
            {personalServers.map(renderServerCard)}
          </div>
        )}
      </div>
    </div>
  );
};

export default ExternalMcp;
