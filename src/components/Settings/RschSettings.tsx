'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  ApiKeysApiError,
  auditApi,
  Button,
  Input,
  mcpServersApi,
  RequestState,
  SettingsPage,
  standardSettingsSections,
  Switch,
  type ApiKeyItem,
  type ApiKeysApi,
  type SettingsSection,
} from '@agent-fabric/core/ui';
import {
  defineSettings,
  outboundSettingsDefinition,
} from '@agent-fabric/core/config/schema';
import {
  Check,
  Copy,
  Download,
  Loader2,
  Shield,
  Smartphone,
} from 'lucide-react';
import { toast } from 'sonner';
import type { UIConfigField } from '@/lib/config/types';
import Infrastructure from './Sections/Infrastructure';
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

/** The saved `auth` setting. A value that is not saved comes from the environment. */
type AuthDocument = { oidc?: Partial<OidcForm> };

const OidcSettings = () => {
  const [auth, setAuth] = useState<AuthDocument>({});
  const [oidc, setOidc] = useState<Partial<OidcForm> | null>(null);
  // Whether sign-in by OIDC is on now, for a switch that was never saved.
  const [enabledNow, setEnabledNow] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    const read = (url: string) =>
      fetch(url).then((res) =>
        res.ok ? res.json() : Promise.reject(new Error('Forbidden')),
      );
    Promise.all([read('/api/settings'), read('/api/auth/capabilities')])
      .then(([settings, capabilities]) => {
        const saved: AuthDocument = settings.values?.auth ?? {};
        setAuth(saved);
        setOidc(saved.oidc ?? {});
        setEnabledNow(Boolean(capabilities.oidcEnabled));
      })
      .catch(() => toast.error('Failed to load OIDC settings.'))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    if (!oidc) return;
    setSaving(true);
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auth: { ...auth, oidc } }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.message || 'Save failed');
      const saved: AuthDocument = json.values?.auth ?? {};
      setAuth(saved);
      setOidc(saved.oidc ?? {});
      toast.success('OIDC authentication settings saved.');
    } catch (err) {
      toast.error((err as Error)?.message || 'Failed to save OIDC settings.');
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
      const res = await fetch('/api/oidc-tests', {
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
        toast.error(`OIDC discovery failed: ${json.message || json.error}`);
      }
    } catch (err) {
      toast.error((err as Error)?.message || 'Discovery test failed.');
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
                Only values saved here are shown; a blank field uses the
                environment variable or the default.
              </p>
            </div>
          </div>
          <Switch
            checked={oidc.enabled ?? enabledNow}
            onCheckedChange={(enabled) => setOidc({ ...oidc, enabled })}
            aria-label="Enable OpenID Connect (OIDC) Multi-User Auth"
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <div className="md:col-span-2">
            <Input
              label="OIDC Issuer URL"
              value={oidc.issuer ?? ''}
              placeholder="https://auth.example.com"
              onChange={(e) => setOidc({ ...oidc, issuer: e.target.value })}
            />
          </div>
          <Input
            label="Client ID"
            value={oidc.clientId ?? ''}
            placeholder="af-rsch"
            onChange={(e) => setOidc({ ...oidc, clientId: e.target.value })}
          />
          <Input
            label="Client Secret"
            type="password"
            autoComplete="off"
            value={oidc.clientSecret ?? ''}
            onChange={(e) => setOidc({ ...oidc, clientSecret: e.target.value })}
          />
          <Input
            label="Public App URL (Callback Base)"
            value={oidc.publicUrl ?? ''}
            placeholder="https://search.example.com"
            onChange={(e) => setOidc({ ...oidc, publicUrl: e.target.value })}
          />
          <Input
            label="Scopes"
            value={oidc.scopes ?? ''}
            placeholder="openid profile groups email offline_access"
            onChange={(e) => setOidc({ ...oidc, scopes: e.target.value })}
          />
          <Input
            label="Groups Claim"
            value={oidc.groupsClaim ?? ''}
            placeholder="groups"
            onChange={(e) => setOidc({ ...oidc, groupsClaim: e.target.value })}
          />
          <Input
            label="Role Mapping (group:role, comma-separated)"
            value={oidc.roleMapping ?? ''}
            placeholder="admins:admin"
            onChange={(e) => setOidc({ ...oidc, roleMapping: e.target.value })}
          />
          <div className="md:col-span-2">
            <Input
              label="Allowed Groups (optional, comma-separated; empty = any authenticated user)"
              value={oidc.allowedGroups ?? ''}
              placeholder="users,admins"
              onChange={(e) =>
                setOidc({ ...oidc, allowedGroups: e.target.value })
              }
            />
          </div>
        </div>

        <div className="flex items-center justify-between pt-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            busy={testing}
            onClick={handleTestDiscovery}
          >
            Test OIDC Discovery
          </Button>

          <Button
            type="button"
            variant="primary"
            size="sm"
            busy={saving}
            onClick={handleSave}
          >
            Save Authentication Settings
          </Button>
        </div>
      </section>
    </div>
  );
};

const KEY_SCOPES = [
  'rsch:search:read',
  'rsch:research:run',
  'rsch:rag:read',
  'rsch:rag:write',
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

const toKeyItem = (
  key: ApiKeyItem & { keyPrefix: string },
): ApiKeyItem => ({
  ...key,
  prefix: key.keyPrefix,
});

/** Core's key client on the replies of `/api/keys`. */
function rschKeysApi(all: boolean): ApiKeysApi {
  return {
    async list() {
      const data = await keysRequest(`/api/keys${all ? '?all=true' : ''}`);
      return data.items.map(toKeyItem);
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
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={copySnippet}
            className="gap-1"
          >
            {copiedSnippet ? <Check size={13} /> : <Copy size={13} />}
            Copy JSON
          </Button>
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
              and a scoped API key (<code>rsch:research:run</code>,{' '}
              <code>rsch:search:read</code>, <code>rsch:rag:read</code>,{' '}
              <code>rsch:rag:write</code>) in the app&apos;s
              Settings tab.
            </p>
          </div>
        </div>
        <a
          href="/api/downloads/android"
          download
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
  (isAdmin ? [...KEY_SCOPES, 'rsch:config:write', 'rsch:admin'] : KEY_SCOPES).map(
    (id) => ({
      id,
      label: id,
    }),
  );

type Access = {
  config: {
    oidcEnabled: boolean;
    fields: Record<string, UIConfigField[]>;
    values: Record<string, unknown>;
  };
  isAdmin: boolean;
  localEnabled: boolean;
  currentUserId?: string;
  /** Unknown if it could not be read, so no password form is offered. */
  authMethod?: string;
};

const OUTBOUND_SCHEMA = defineSettings(outboundSettingsDefinition);

function buildSections({
  config,
  isAdmin,
  localEnabled,
  currentUserId,
  authMethod,
}: Access): SettingsSection[] {
  const own = (
    id: string,
    title: string,
    Component: React.ComponentType<{
      fields: UIConfigField[];
      values: Record<string, unknown>;
    }>,
    dataAdd: string,
    adminOnly = false,
  ) => ({
    id,
    title,
    adminOnly,
    render: () => (
      <Component
        fields={config.fields[dataAdd] as UIConfigField[]}
        values={config.values[dataAdd] as Record<string, unknown>}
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
    own('search', 'Search', Search, 'search', true),
    own('scraping', 'Scraping / Crawl4AI', Scraping, 'scraping', true),
    own(
      'infrastructure',
      'Infrastructure',
      Infrastructure,
      'infrastructure',
      true,
    ),
    // For every user, so not admin-only.
    {
      id: 'clients',
      title: 'Client setup',
      adminOnly: false,
      render: () => <McpClientExtras />,
    },
  ].filter((section) => isAdmin || !section.adminOnly);

  return standardSettingsSections({
    authentication: {
      oidcEnabled: Boolean(config.oidcEnabled),
      oidcSettings: isAdmin ? <OidcSettings /> : undefined,
      authMethod,
      canChangeOwnPassword: authMethod === 'local' && Boolean(currentUserId),
      localEnabled,
      isAdmin,
      currentUserId,
      baseUrl: '/api/auth/local-users',
    },
    apiKeys: {
      api: rschKeysApi(isAdmin),
      scopes: keyScopes(isAdmin),
      defaultScopes: KEY_SCOPES,
      canManageAll: isAdmin,
    },
    general: { schema: OUTBOUND_SCHEMA },
    providers: true,
    modelRoles: true,
    agents: { unavailable: 'af-rsch has no agents.' },
    mcpServers: {
      api: mcpServersApi(),
      isAdmin,
      // The chat's server list listens for this.
      onChanged: () => {
        window.dispatchEvent(new Event('af-rsch:mcp-servers-changed'));
      },
    },
    audit: { api: auditApi() },
    own: ownSections,
  });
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

/** How the user signed in. A failure is reported and leaves the page usable. */
async function loadAuthMethod(): Promise<string | undefined> {
  try {
    const res = await fetch('/api/auth/session', { cache: 'no-store' });
    return res.ok ? (await res.json())?.actor?.authMethod : undefined;
  } catch {
    toast.error('Failed to load your sign-in method.');
    return undefined;
  }
}

const RschSettings = () => {
  const [access, setAccess] = useState<Access | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const load = async () => {
      const [capRes, meRes, authMethod] = await Promise.all([
        fetch('/api/auth/capabilities', { cache: 'no-store' }),
        fetch('/api/auth/me', { cache: 'no-store' }),
        loadAuthMethod(),
      ]);
      if (!meRes.ok) throw new Error('Failed to load settings');
      const capabilities = capRes.ok ? await capRes.json() : null;
      const me = await meRes.json();
      const isAdmin = Boolean(me.openDev) || me.user?.role === 'admin';

      let settings: { values?: Record<string, unknown> } | null = null;
      let providersData: { providers?: unknown[]; types?: UIConfigField[] } | null = null;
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
        authMethod,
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
