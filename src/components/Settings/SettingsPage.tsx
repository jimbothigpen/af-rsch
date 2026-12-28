'use client';

import { useEffect, useState } from 'react';
import { defineSettings } from '@agent-fabric/core/config';
import { SettingsPage, RequestState, standardSettingsSections, providersApi, modelRolesApi, mcpServersApi, type SettingsSection, type ApiKeyItem } from '@agent-fabric/core/ui';
import type { UIConfigField, ModelProviderUISection } from '@/lib/config/types';
import Authentication from './Sections/Authentication';
import Preferences from './Sections/Preferences';
import Personalization from './Sections/Personalization';
import Search from './Sections/Search';
import Scraping from './Sections/Scraping';
import Infrastructure from './Sections/Infrastructure';
import ModelSelect from './Sections/Models/ModelSelect';
import { Button } from '@agent-fabric/core/ui';

type ConfigReply = { fields: Record<string, any>; values: Record<string, any> };
type Session = { openDev?: boolean; authenticated?: boolean; oidcEnabled?: boolean; authMethod?: string; user?: { id?: string; username?: string; name?: string; email?: string; role?: string } };
type Capabilities = { localEnabled?: boolean };

async function request(url: string, method = 'GET', body?: unknown): Promise<any> {
const response = await fetch(url, { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const data = await response.json();
if (!response.ok) throw new Error(data.message || data.error || `Request failed (${response.status})`);
return data;
}

function providerTypes(fields: ModelProviderUISection[] = []) {
return fields.map(provider => ({ key: provider.key, name: provider.name, fields: defineSettings(Object.fromEntries(provider.fields.map(field => [field.key, {
type: field.type === 'switch' ? 'boolean' : field.type === 'select' ? 'choice' : 'string',
description: field.name, secret: field.type === 'password',
...('default' in field ? { default: field.default } : {}),
...(field.type === 'select' ? { options: field.options.map(option => option.value) } : {}),
}])) as any) }));
}

const keyItem = (item: any): ApiKeyItem => ({ ...item, prefix: item.keyPrefix });

function KeyConnections() {
const [copied, setCopied] = useState(false);
const origin = typeof window === 'undefined' ? '' : window.location.origin;
const snippet = JSON.stringify({ mcpServers: { af_rsch: { url: `${origin}/api/mcp`, headers: { Authorization: 'Bearer YOUR_API_KEY' } } } }, null, 2);
return <section className="space-y-3">
<h3>MCP client configuration</h3>
<p>Use a scoped API key with the stateless Streamable HTTP endpoint <code>/api/mcp</code>.</p>
<pre className="overflow-x-auto whitespace-pre-wrap break-all">{snippet}</pre>
<Button onClick={async () => { await navigator.clipboard.writeText(snippet); setCopied(true); }}>{copied ? 'Copied' : 'Copy JSON'}</Button>
<h3>Android native client (AG-UI + A2UI)</h3>
<p>Enter {origin} and a key with agui, search, rag:read and rag:write scopes in the app settings.</p>
<a href="/api/downloads/android">Download Android APK</a>
</section>;
}

export function settingsSections(config: ConfigReply, session: Session, capabilities: Capabilities): SettingsSection[] {
const isAdmin = session.openDev === true || (session.authenticated === true && session.user?.role === 'admin');
const providers = { ...providersApi(), list: async () => (await request('/api/config')).values.modelProviders };
const roleClient = modelRolesApi('/api/admin/roles');
const mcp = mcpServersApi();
const own: SettingsSection[] = [];
for (const [id, title, Component] of [
['preferences', 'Preferences', Preferences],
['personalization', 'Personalization', Personalization],
['search', 'Search', Search],
['scraping', 'Scraping / Crawl4AI', Scraping],
] as const) {
if ((id === 'search' || id === 'scraping') && !isAdmin) continue;
if (!config.fields[id]) continue;
own.push({ id, title, render: () => <Component fields={config.fields[id] as UIConfigField[]} values={config.values[id] ?? {}} /> });
}
if (isAdmin) own.push({ id: 'infrastructure', title: 'Infrastructure', render: () => <Infrastructure /> });
if (isAdmin && config.values.modelProviders) own.push({ id: 'model-selection', title: 'Model selection', render: () => <div className="space-y-4"><ModelSelect providers={config.values.modelProviders.filter((p: any) => !p.chatModels.some((m: any) => m.key === 'error'))} type="chat" /><ModelSelect providers={config.values.modelProviders.filter((p: any) => !p.embeddingModels.some((m: any) => m.key === 'error'))} type="embedding" /></div> });
own.push({ id: 'connections', title: 'Client connections', render: () => <KeyConnections /> });
return standardSettingsSections({
authentication: { isAdmin, localEnabled: capabilities.localEnabled === true, oidcEnabled: session.oidcEnabled === true, authMethod: session.authMethod, currentUserId: session.user?.id || session.user?.username, currentUserLabel: session.user?.name || session.user?.email || session.user?.username, oidcSettings: isAdmin ? <Authentication /> : undefined },
apiKeys: { canManageAll: isAdmin, scopes: ['search', 'scrape', 'rag:read', 'rag:write', 'openai', 'a2a', 'agui', ...(isAdmin ? ['admin'] : [])].map(id => ({ id, label: id })), defaultScopes: ['search', 'scrape', 'rag:read', 'rag:write', 'openai', 'a2a', 'agui'], api: {
list: async () => (await request(`/api/keys${isAdmin ? '?all=true' : ''}`)).keys.map(keyItem),
create: async input => { const result = await request('/api/keys', 'POST', input); return { ...keyItem(result.apiKey), key: result.token }; },
revoke: async id => { await request(`/api/keys/${encodeURIComponent(id)}`, 'DELETE'); },
} },
providers: { api: providers, types: providerTypes(config.fields.modelProviders) },
modelRoles: { api: { ...roleClient, save: async roles => { await request('/api/admin/roles', 'POST', { roles }); } }, providersApi: providers },
mcpServers: { isAdmin, api: { ...mcp, list: async () => (await request('/api/mcp-servers')).servers, create: input => request('/api/mcp-servers', 'POST', { ...input, authHeader: input.authHeaderValue }), update: (id, patch) => request(`/api/mcp-servers/${encodeURIComponent(id)}`, 'PATCH', { ...patch, authHeader: patch.authHeaderValue }), test: async target => { const data = await request('/api/mcp-servers/test', 'POST', 'id' in target ? target : { ...target, authHeader: target.authHeaderValue }); return { ...data, message: data.message || data.error || '' }; } }, onChanged: () => { window.dispatchEvent(new Event('af-rsch:mcp-servers-changed')); } },
audit: { api: { list: async query => { const data = await request(`/api/admin/audit-logs${query?.limit ? `?limit=${query.limit}` : ''}`); const items = data.logs.filter((item: any) => (!query?.actor || item.actor?.includes(query.actor)) && (!query?.action || item.action.includes(query.action)) && (!query?.from || item.createdAt >= query.from) && (!query?.to || item.createdAt <= query.to)); return { items, nextCursor: null }; } } },
agents: undefined,
own,
});
}

export default function ResearchSettingsPage() {
const [data, setData] = useState<{ config: ConfigReply; session: Session; capabilities: Capabilities }>();
const [error, setError] = useState<string>();
useEffect(() => { let active = true; Promise.all([request('/api/config'), request('/api/auth/me'), request('/api/auth/capabilities')]).then(([config, session, capabilities]) => { if (active) setData({ config, session, capabilities }); }).catch(error => { if (active) setError(error.message); }); return () => { active = false; }; }, []);
if (error) return <RequestState error={error} />;
if (!data) return <RequestState loading loadingLabel="Loading settings" />;
return <SettingsPage sections={settingsSections(data.config, data.session, data.capabilities)} />;
}
