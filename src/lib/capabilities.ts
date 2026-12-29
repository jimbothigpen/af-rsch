import { isLocalAdminEnabled, isLocalLoginEnabled } from '@agent-fabric/core/auth';
import {
  buildCapabilitiesPayload,
  isUiEnabled,
  json,
  resolveVersion,
  type CapabilitiesHandlerOptions,
  type CapabilitiesPayload,
  type CapabilityMcpToolInput,
  type ConfigUiHint,
} from '@agent-fabric/core/ops';
import { catalogue } from '@agent-fabric/core/contract';
import { z } from 'zod';
import { API_KEY_SCOPES } from './auth/apiKeys';
import { getOidcConfig } from './auth/config';
import { getEnvBool, getEnvInt } from './config/env';
import { createAfRschMcpTools, MCP_TOOL_SCOPES } from './mcp/server';

export const RSCH_MCP_TOOLS: readonly CapabilityMcpToolInput[] = createAfRschMcpTools({
  actor: {
    userId: 'capabilities',
    role: 'user',
    tenantId: 'default',
    groups: [],
    oidcEnabled: false,
  },
}).map((tool) => ({
  name: tool.name,
  description: tool.description,
  scopes: MCP_TOOL_SCOPES[tool.name] ?? [],
  annotations: tool.annotations,
  inputSchema: tool.inputSchema,
}));

export const RSCH_CONFIG_SCHEMA = z.object({
  PUBLIC_URL: z.string().url().optional(),
  TRUST_PROXY: z.number().int().min(0).default(0),
  UI_ENABLED: z.boolean().default(true),
  MCP_ENABLED: z.boolean().default(true),
  DB_BACKEND: z.enum(['sqlite', 'postgres']).default('sqlite'),
  DATA_DIR: z.string().default('/data'),
  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),
  AF_RSCH_SEARXNG_API_URL: z.string().url().optional(),
  AF_RSCH_SCRAPER_BACKEND: z.enum(['auto', 'fetch', 'crawl4ai', 'playwright']).default('auto'),
  AF_RSCH_CRAWL4AI_URL: z.string().url().optional(),
  OIDC_ENABLED: z.boolean().default(false),
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  LOCAL_LOGIN_ENABLED: z.boolean().default(true),
  LOCAL_ADMIN_ENABLED: z.boolean().default(true),
  AF_KEYS_URL: z.string().url().optional(),
});

export const RSCH_CONFIG_UI_HINTS: Record<string, ConfigUiHint> = {
  PUBLIC_URL: {
    label: 'Public URL',
    description: 'External base URL used for cookie attributes, OIDC redirects, and OpenAPI servers.',
    section: 'general',
    widgetHint: 'text',
    envVar: 'PUBLIC_URL',
    restartRequired: true,
    order: 10,
  },
  TRUST_PROXY: {
    label: 'Trusted Proxy Hops',
    description: 'Number of reverse-proxy hops trusted for X-Forwarded-* headers (0 disables proxy trust).',
    section: 'general',
    widgetHint: 'number',
    envVar: 'TRUST_PROXY',
    restartRequired: true,
    order: 15,
  },
  UI_ENABLED: {
    label: 'UI Enabled',
    description: 'Serve the web UI (false returns 404 on UI paths while keeping API and MCP live).',
    section: 'features',
    widgetHint: 'boolean',
    envVar: 'UI_ENABLED',
    restartRequired: true,
    order: 20,
  },
  MCP_ENABLED: {
    label: 'MCP Enabled',
    description: 'Enable the Streamable HTTP MCP endpoint at /api/mcp.',
    section: 'features',
    widgetHint: 'boolean',
    envVar: 'MCP_ENABLED',
    restartRequired: true,
    order: 30,
  },
  DB_BACKEND: {
    label: 'Database Backend',
    description: 'Persistence backend (sqlite for standalone, postgres for HA).',
    section: 'storage',
    widgetHint: 'select',
    options: ['sqlite', 'postgres'],
    envVar: 'DB_BACKEND',
    restartRequired: true,
    order: 40,
  },
  DATA_DIR: {
    label: 'Data Directory',
    description: 'Directory for SQLite database and local workspace storage.',
    section: 'storage',
    widgetHint: 'text',
    envVar: 'DATA_DIR',
    restartRequired: true,
    order: 50,
  },
  DATABASE_URL: {
    label: 'PostgreSQL URL',
    description: 'PostgreSQL connection string when DB_BACKEND=postgres.',
    section: 'storage',
    widgetHint: 'secret',
    secret: true,
    sensitive: true,
    envVar: 'DATABASE_URL',
    restartRequired: true,
    order: 60,
  },
  REDIS_URL: {
    label: 'Redis URL',
    description: 'Optional Redis connection string for distributed caching and job state.',
    section: 'cache',
    widgetHint: 'secret',
    secret: true,
    sensitive: true,
    envVar: 'REDIS_URL',
    restartRequired: true,
    order: 70,
  },
  AF_RSCH_SEARXNG_API_URL: {
    label: 'SearXNG URL',
    description: 'Base URL for the SearXNG metasearch backend.',
    section: 'search',
    widgetHint: 'text',
    envVar: 'AF_RSCH_SEARXNG_API_URL',
    order: 80,
  },
  AF_RSCH_SCRAPER_BACKEND: {
    label: 'Scraper Backend',
    description: 'Preferred web scraping backend (auto, fetch, crawl4ai, or playwright).',
    section: 'search',
    widgetHint: 'select',
    options: ['auto', 'fetch', 'crawl4ai', 'playwright'],
    envVar: 'AF_RSCH_SCRAPER_BACKEND',
    order: 90,
  },
  AF_RSCH_CRAWL4AI_URL: {
    label: 'Crawl4AI URL',
    description: 'Base URL for the optional Crawl4AI scraping service.',
    section: 'search',
    widgetHint: 'text',
    envVar: 'AF_RSCH_CRAWL4AI_URL',
    order: 100,
  },
  OIDC_ENABLED: {
    label: 'OIDC Enabled',
    description: 'Enable OpenID Connect SSO authentication.',
    section: 'auth',
    widgetHint: 'boolean',
    envVar: 'OIDC_ENABLED',
    restartRequired: true,
    order: 110,
  },
  OIDC_ISSUER: {
    label: 'OIDC Issuer',
    description: 'OIDC provider discovery issuer URL.',
    section: 'auth',
    widgetHint: 'text',
    envVar: 'OIDC_ISSUER',
    restartRequired: true,
    order: 120,
  },
  OIDC_CLIENT_ID: {
    label: 'OIDC Client ID',
    description: 'OAuth 2.0 / OIDC client identifier.',
    section: 'auth',
    widgetHint: 'text',
    envVar: 'OIDC_CLIENT_ID',
    restartRequired: true,
    order: 130,
  },
  OIDC_CLIENT_SECRET: {
    label: 'OIDC Client Secret',
    description: 'Optional confidential client secret for OIDC code exchange.',
    section: 'auth',
    widgetHint: 'secret',
    secret: true,
    sensitive: true,
    envVar: 'OIDC_CLIENT_SECRET',
    restartRequired: true,
    order: 140,
  },
  LOCAL_LOGIN_ENABLED: {
    label: 'Local Login Enabled',
    description: 'Allow username/password login for local accounts.',
    section: 'auth',
    widgetHint: 'boolean',
    envVar: 'LOCAL_LOGIN_ENABLED',
    order: 150,
  },
  LOCAL_ADMIN_ENABLED: {
    label: 'Local Admin Enabled',
    description: 'Allow the environment-configured break-glass admin account.',
    section: 'auth',
    widgetHint: 'boolean',
    envVar: 'LOCAL_ADMIN_ENABLED',
    order: 160,
  },
  AF_KEYS_URL: {
    label: 'af-keys URL',
    description: 'Optional central af-keys base URL for af_live_* bearer token introspection.',
    section: 'auth',
    widgetHint: 'text',
    envVar: 'AF_KEYS_URL',
    restartRequired: true,
    order: 170,
  },
};

function resolveTrustProxyHops(): number {
  const raw = getEnvInt('TRUST_PROXY', 0);
  return Math.max(0, raw);
}

export function getCapabilitiesOptions(): CapabilitiesHandlerOptions {
  const oidc = getOidcConfig();
  return {
    service: 'af-rsch',
    version: resolveVersion().version,
    runtimeFlags: {
      uiEnabled: isUiEnabled(),
      oidcEnabled: oidc.enabled,
      mcpEnabled: getEnvBool('MCP_ENABLED', true),
      localLogin: isLocalLoginEnabled(),
      localAdmin: isLocalAdminEnabled(),
      trustProxy: resolveTrustProxyHops(),
    },
    scopes: [...API_KEY_SCOPES],
    mcpTools: RSCH_MCP_TOOLS,
    config: {
      schema: RSCH_CONFIG_SCHEMA,
      uiHints: RSCH_CONFIG_UI_HINTS,
    },
  };
}

export type RschCapabilitiesPayload = CapabilitiesPayload & {
  /** Every capability of the installed `@agent-fabric/core` and `models`, used here or not. */
  coreCapabilities: { id: string; area: string; title: string }[];
};

export function buildRschCapabilities(): RschCapabilitiesPayload {
  return {
    ...buildCapabilitiesPayload(getCapabilitiesOptions()),
    coreCapabilities: catalogue.map(({ id, area, title }) => ({ id, area, title })),
  };
}

export function capabilitiesHandler(): Response {
  return json(buildRschCapabilities());
}
