'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  ApiKeysApiError,
  ApiKeysPanel,
  AuthenticationSection,
  mcpServersApi,
  RequestState,
  SettingsPage,
  standardSettingsSections,
  type ApiKeyItem,
  type ApiKeysApi,
  type AuditApi,
  type SettingsSection,
} from '@agent-fabric/core/ui';
import {
  Check,
  Copy,
  Download,
  Loader2,
  Shield,
  Smartphone,
} from 'lucide-react';
import { Switch } from '@headlessui/react';
import { toast } from 'sonner';
import type { UIConfigField } from '@/lib/config/types';
import Infrastructure from './Sections/Infrastructure';
import ModelRoles from './Sections/ModelRoles';
import Models from './Sections/Models/Section';
import Personalization from './Sections/Personalization';
import Preferences from './Sections/Preferences';
import Scraping from './Sections/Scraping';
import Search from './Sections/Search';

type OidcForm = {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  groupsClaim: string;
  usernameClaim: string;
  roleMapping: string;
  allowedGroups: string;
  publicUrl: string;
  sessionTtlSeconds: number;
};

const inputCls =
  'w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-3 py-2 !text-xs text-af-dark-primary/80 dark:text-af-light-primary/80 placeholder:text-af-dark-primary/40 dark:placeholder:text-af-light-primary/40 focus-visible:outline-none focus-visible:border-light-300 dark:focus-visible:border-dark-300 disabled:cursor-not-allowed disabled:opacity-60';

const OidcSettings = () => {
  const [oidc, setOidc] = useState<OidcForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    fetch('/api/admin/auth')
      .then((res) =>
        res.ok ? res.json() : Promise.reject(new Error('Forbidden')),
      )
      .then((data) => setOidc(data.oidc))
      .catch(() => toast.error('Failed to load OIDC settings.'))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    if (!oidc) return;
    setSaving(true);
    try {
      const res = await fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(oidc),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Save failed');
      setOidc(json.oidc);
      toast.success('OIDC authentication settings saved.');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save OIDC settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestDiscovery = async () => {
    if (!oidc?.issuer) {
      toast.error('Enter an OIDC Issuer URL first.');
      return;
    }
    setTesting(true);
    try {
      const res = await fetch('/api/admin/auth/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issuer: oidc.issuer }),
      });
      const json = await res.json();
      if (json.ok) {
        toast.success(
          `OIDC discovery OK (${json.latencyMs}ms): ${json.issuer}`,
        );
      } else {
        toast.error(`OIDC discovery failed: ${json.error}`);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Discovery test failed.');
    } finally {
      setTesting(false);
    }
  };

  if (loading || !oidc) {
    return (
      <div className="flex items-center justify-center p-10 text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading authentication settings...
      </div>
    );
  }

  return (
    <div>
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-4 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-af-accent-500" />
            <div>
              <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                OpenID Connect (OIDC) Multi-User Auth
              </h4>
              <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                Enable multi-user SSO via any OIDC identity provider with
                per-user chat/upload isolation and group-based admin RBAC.
              </p>
            </div>
          </div>
          <Switch
            checked={oidc.enabled}
            onChange={(enabled) => setOidc({ ...oidc, enabled })}
            className="group relative flex h-6 w-12 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-af-light-primary/10 p-1 transition-colors data-[checked]:bg-af-accent-500"
          >
            <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-af-light-primary shadow-lg transition group-data-[checked]:translate-x-6" />
          </Switch>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <div className="md:col-span-2">
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              OIDC Issuer URL
            </label>
            <input
              className={inputCls}
              value={oidc.issuer}
              placeholder="https://auth.example.com"
              onChange={(e) => setOidc({ ...oidc, issuer: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Client ID
            </label>
            <input
              className={inputCls}
              value={oidc.clientId}
              placeholder="af-rsch"
              onChange={(e) => setOidc({ ...oidc, clientId: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Client Secret
            </label>
            <input
              className={inputCls}
              type="password"
              autoComplete="off"
              value={oidc.clientSecret}
              onChange={(e) =>
                setOidc({ ...oidc, clientSecret: e.target.value })
              }
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Public App URL (Callback Base)
            </label>
            <input
              className={inputCls}
              value={oidc.publicUrl}
              placeholder="https://search.example.com"
              onChange={(e) => setOidc({ ...oidc, publicUrl: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Scopes
            </label>
            <input
              className={inputCls}
              value={oidc.scopes}
              placeholder="openid profile groups email offline_access"
              onChange={(e) => setOidc({ ...oidc, scopes: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Groups Claim
            </label>
            <input
              className={inputCls}
              value={oidc.groupsClaim}
              placeholder="groups"
              onChange={(e) =>
                setOidc({ ...oidc, groupsClaim: e.target.value })
              }
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Role Mapping (group:role, comma-separated)
            </label>
            <input
              className={inputCls}
              value={oidc.roleMapping}
              placeholder="admins:admin"
              onChange={(e) =>
                setOidc({ ...oidc, roleMapping: e.target.value })
              }
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Allowed Groups (optional, comma-separated; empty = any
              authenticated user)
            </label>
            <input
              className={inputCls}
              value={oidc.allowedGroups}
              placeholder="users,admins"
              onChange={(e) =>
                setOidc({ ...oidc, allowedGroups: e.target.value })
              }
            />
          </div>
        </div>

        <div className="flex items-center justify-between pt-2">
          <button
            type="button"
            disabled={testing}
            onClick={handleTestDiscovery}
            className="px-3 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 transition flex items-center gap-1.5"
          >
            {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Test OIDC Discovery
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className="px-4 py-2 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium disabled:opacity-70 hover:opacity-90 active:scale-95 transition flex items-center gap-1.5"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Authentication Settings
          </button>
        </div>
      </section>
    </div>
  );
};

/**
 * Sign-in part: OIDC settings, local users and the own password. Also rendered
 * by the settings dialog.
 */
export const SignInPart = ({
  oidcEnabled,
  isAdmin,
  localEnabled,
  currentUserId,
}: {
  oidcEnabled: boolean;
  isAdmin: boolean;
  localEnabled: boolean;
  currentUserId?: string;
}) => {
  // Unknown until loaded, so an OIDC user never sees the password form.
  const [authMethod, setAuthMethod] = useState<string | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch('/api/auth/session', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((session) => setAuthMethod(session?.actor?.authMethod))
      .catch(() => toast.error('Failed to load your sign-in method.'))
      .finally(() => setLoaded(true));
  }, []);

  return (
    <AuthenticationSection
      oidcEnabled={oidcEnabled}
      oidcSettings={isAdmin ? <OidcSettings /> : undefined}
      authMethod={authMethod}
      canChangeOwnPassword={
        loaded && authMethod === 'local' && Boolean(currentUserId)
      }
      localEnabled={localEnabled}
      isAdmin={isAdmin}
      currentUserId={currentUserId}
      baseUrl="/api/auth/local-users"
    />
  );
};

const KEY_SCOPES = [
  'search',
  'scrape',
  'rag:read',
  'rag:write',
  'openai',
  'a2a',
  'agui',
];

async function keysRequest(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiKeysApiError(
      res.status,
      body?.message || body?.error || 'API key request failed',
    );
  }
  return body;
}

const toKeyItem = (key: any): ApiKeyItem => ({
  ...key,
  prefix: key.keyPrefix,
});

/** Core's key client on the replies of `/api/keys`. */
function rschKeysApi(all: boolean): ApiKeysApi {
  return {
    async list() {
      const data = await keysRequest(`/api/keys${all ? '?all=true' : ''}`);
      return data.keys.map(toKeyItem);
    },
    async create(input) {
      const data = await keysRequest('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      return { ...toKeyItem(data.apiKey), key: data.token };
    },
    async revoke(id) {
      await keysRequest(`/api/keys/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },
  };
}

/**
 * Core's audit client on `/api/admin/audit-logs`. That address has no filters
 * or cursor, so the filters apply to the newest 500 entries.
 */
const rschAuditApi: AuditApi = {
  async list({ actor, action, from, to } = {}) {
    const res = await fetch('/api/admin/audit-logs?limit=500');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.message || 'Failed to read audit logs');
    const items = (
      body.logs as Awaited<ReturnType<AuditApi['list']>>['items']
    ).filter(
      (item) =>
        (!actor || item.actor === actor) &&
        (!action || item.action === action) &&
        (!from || Date.parse(item.createdAt) >= Date.parse(from)) &&
        (!to || Date.parse(item.createdAt) <= Date.parse(to)),
    );
    return { items, nextCursor: null };
  },
};

const McpClientExtras = () => {
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const origin = window.location.origin;

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        af_rsch: {
          url: `${origin}/api/mcp`,
          headers: {
            Authorization: `Bearer af_rsch_live_YOUR_API_KEY`,
          },
        },
      },
    },
    null,
    2,
  );

  const copySnippet = () => {
    navigator.clipboard.writeText(mcpSnippet);
    setCopiedSnippet(true);
    setTimeout(() => setCopiedSnippet(false), 2000);
  };

  return (
    <div className="space-y-6">
      {/* Ready-to-Paste MCP Client Config */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-2.5 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <div>
            <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
              MCP Client Configuration
            </h4>
            <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
              Stateless Streamable HTTP endpoint compatible with Claude, Cursor,
              Windsurf, and OpenAI MCP clients.
            </p>
          </div>
          <button
            type="button"
            onClick={copySnippet}
            className="px-2.5 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 flex items-center gap-1"
          >
            {copiedSnippet ? <Check size={13} /> : <Copy size={13} />}
            Copy JSON
          </button>
        </div>
        <pre className="text-xs p-3 rounded-lg bg-light-secondary dark:bg-dark-secondary border border-light-200 dark:border-dark-200 overflow-x-auto text-af-dark-primary/80 dark:text-af-light-primary/80">
          {mcpSnippet}
        </pre>
      </section>

      {/* Native Android Companion App */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-af-accent-500/10 border border-af-accent-500/20 text-af-accent-500">
            <Smartphone size={18} />
          </div>
          <div>
            <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
              Android Native Client (AG-UI + A2UI)
            </h4>
            <p className="text-xs text-af-dark-primary/55 dark:text-af-light-primary/55 mt-0.5">
              Download the signed Android APK, then enter{' '}
              <code className="text-af-accent-600 dark:text-af-accent-500">
                {origin}
              </code>{' '}
              and a scoped API key (<code>agui</code>, <code>search</code>,{' '}
              <code>rag:read</code>, <code>rag:write</code>) in the app&apos;s
              Settings tab.
            </p>
          </div>
        </div>
        <a
          href="/api/downloads/android"
          className="shrink-0 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-af-accent-500 text-af-light-primary hover:opacity-90 transition"
        >
          <Download size={14} />
          Download APK
        </a>
      </section>
    </div>
  );
};

const keyScopes = (isAdmin: boolean) =>
  (isAdmin ? [...KEY_SCOPES, 'admin'] : KEY_SCOPES).map((id) => ({
    id,
    label: id,
  }));

/** API keys part with the MCP client setup. Also rendered by the dialog. */
export const ApiKeysPart = ({ isAdmin }: { isAdmin: boolean }) => {
  const api = useMemo(() => rschKeysApi(isAdmin), [isAdmin]);
  return (
    <div className="space-y-6">
      <ApiKeysPanel
        api={api}
        scopes={keyScopes(isAdmin)}
        defaultScopes={KEY_SCOPES}
        canManageAll={isAdmin}
      />
      <McpClientExtras />
    </div>
  );
};

type Access = {
  config: any;
  isAdmin: boolean;
  localEnabled: boolean;
  currentUserId?: string;
};

function buildSections({
  config,
  isAdmin,
  localEnabled,
  currentUserId,
}: Access): SettingsSection[] {
  const own = (
    id: string,
    title: string,
    Component: React.ComponentType<any>,
    dataAdd: string,
    adminOnly = false,
  ) => ({
    id,
    title,
    adminOnly,
    render: () => (
      <Component
        fields={config.fields[dataAdd]}
        values={config.values[dataAdd]}
      />
    ),
  });
  const ownSections = [
    own('preferences', 'Preferences', Preferences, 'preferences'),
    own(
      'personalization',
      'Personalization',
      Personalization,
      'personalization',
    ),
    own('models', 'Models', Models, 'modelProviders', true),
    own('model-roles', 'Model Roles', ModelRoles, 'modelRoles', true),
    own('search', 'Search', Search, 'search', true),
    own('scraping', 'Scraping / Crawl4AI', Scraping, 'scraping', true),
    own(
      'infrastructure',
      'Infrastructure',
      Infrastructure,
      'infrastructure',
      true,
    ),
  ].filter((section) => isAdmin || !section.adminOnly);

  const signIn = {
    oidcEnabled: Boolean(config.oidcEnabled),
    isAdmin,
    localEnabled,
    currentUserId,
  };
  return (
    standardSettingsSections({
      authentication: signIn,
      apiKeys: { canManageAll: isAdmin },
      mcpServers: {
        api: mcpServersApi(),
        isAdmin,
        // The chat's server list listens for this.
        onChanged: () => {
          window.dispatchEvent(new Event('af-rsch:mcp-servers-changed'));
        },
      },
      audit: { api: rschAuditApi },
      own: ownSections,
    })
      // rsch has no /api/agents.
      .filter((section) => section.id !== 'agents')
      .map((section) => {
        if (section.id === 'auth') {
          return { ...section, render: () => <SignInPart {...signIn} /> };
        }
        if (section.id === 'api-keys') {
          return {
            ...section,
            render: () => <ApiKeysPart isAdmin={isAdmin} />,
          };
        }
        return section;
      })
  );
}

const UI_CONFIG_SECTIONS: Record<
  'preferences' | 'personalization' | 'search',
  UIConfigField[]
> = {
  preferences: [
    {
      name: 'Theme',
      key: 'theme',
      type: 'select',
      options: [
        { name: 'Light', value: 'light' },
        { name: 'Dark', value: 'dark' },
      ],
      required: false,
      description: 'Choose between light and dark layouts for the app.',
      default: 'dark',
      scope: 'client',
    },
    {
      name: 'Auto video & image search',
      key: 'autoMediaSearch',
      type: 'switch',
      required: false,
      description: 'Automatically search for relevant images and videos.',
      default: true,
      scope: 'client',
    },
  ],
  personalization: [
    {
      name: 'Measurement Units',
      key: 'measurementUnits',
      type: 'select',
      required: false,
      description:
        'Choose consistent measurement units for answers and tool results.',
      default: 'auto',
      scope: 'client',
      options: [
        { name: 'Auto (match query)', value: 'auto' },
        { name: 'Imperial (lb, mi, °F)', value: 'imperial' },
        { name: 'Metric (kg, km, °C)', value: 'metric' },
      ],
    },
    {
      name: 'System Instructions',
      key: 'systemInstructions',
      type: 'textarea',
      required: false,
      description: 'Add custom behavior or tone for the model.',
      placeholder:
        'e.g., "Respond in a friendly and concise tone" or "Use British English and format answers as bullet points."',
      scope: 'client',
    },
  ],
  search: [
    {
      name: 'SearXNG URL',
      key: 'searxngURL',
      type: 'string',
      required: false,
      description: 'The URL of your SearXNG instance',
      placeholder: 'http://localhost:4000',
      default: '',
      scope: 'server',
      env: 'AF_RSCH_SEARXNG_API_URL',
    },
  ],
};

const RschSettings = () => {
  const [access, setAccess] = useState<Access | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const load = async () => {
      const [capRes, meRes] = await Promise.all([
        fetch('/api/auth/capabilities', { cache: 'no-store' }),
        fetch('/api/auth/me', { cache: 'no-store' }),
      ]);
      if (!meRes.ok) throw new Error('Failed to load settings');
      const capabilities = capRes.ok ? await capRes.json() : null;
      const me = await meRes.json();
      const isAdmin = Boolean(me.openDev) || me.user?.role === 'admin';

      let settings: { values?: Record<string, any> } | null = null;
      let providersData: { providers?: any[]; types?: any[] } | null = null;
      if (isAdmin) {
        const [settingsRes, providersRes] = await Promise.all([
          fetch('/api/settings', { cache: 'no-store' }),
          fetch('/api/providers', { cache: 'no-store' }),
        ]);
        if (!settingsRes.ok) throw new Error('Failed to load settings');
        settings = await settingsRes.json();
        providersData = providersRes.ok ? await providersRes.json() : null;
      }

      setAccess({
        config: {
          oidcEnabled: Boolean(me.oidcEnabled),
          fields: {
            ...UI_CONFIG_SECTIONS,
            modelProviders: providersData?.types ?? [],
          },
          values: {
            preferences: settings?.values?.preferences ?? {},
            personalization: settings?.values?.personalization ?? {},
            search: settings?.values?.search ?? {},
            modelProviders: providersData?.providers ?? [],
          },
        },
        isAdmin,
        localEnabled: Boolean(capabilities?.localEnabled),
        currentUserId: me.user?.id || me.user?.username,
      });
    };
    load().catch((error) => {
      console.error('Error fetching config:', error);
      setFailed(true);
    });
  }, []);

  const sections = useMemo(
    () => (access ? buildSections(access) : null),
    [access],
  );

  if (failed) {
    return <RequestState error="Failed to load configuration." />;
  }
  if (!sections) {
    return <RequestState loading />;
  }
  return <SettingsPage sections={sections} />;
};

export default RschSettings;
