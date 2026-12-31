import { createConfigManagerProviderStore } from '@agent-fabric/models';
import path from 'node:path';
import fs from 'fs';
import {
  ConfigManager as CoreConfigManager,
  configManagerOutboundSettings,
  createDbConfigStore,
  createSettingsRoutes,
  decryptSecretsInObject,
  defineSettings,
  outboundSettingsDefinition,
  setOutboundSettingsProvider,
} from '@agent-fabric/core/config';
import {
  createAgentDefinitionRoutes,
  createAssistantRoutes,
  SETTINGS_AGENT_DEFINITION,
} from '@agent-fabric/core/agent';
import { createActor, type AuditEntryInput } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import { Config, ConfigModelProvider, UIConfigSections } from './types';
import { hashObj } from '../utils/hash';
import { getModelProvidersUIConfigSection } from '../models/providers';
import { getEnvBool, getEnvOrFile } from './env';
import {
  assertNoBaoRefs,
  encryptionOptions,
  isRedactedSecret,
  isSecretField,
  mergeRedactedConfig,
  redactFullConfig,
} from './secrets';
import { getBootstrapConfig } from './bootstrap';
import type { RagActor } from '../rag/types';
import { getCoreDbClient } from '../db/client';
import { runMigrations } from '../db/migrate';
import { publishChannel, subscribeChannel } from '../cache';
import { errorFields, logger } from '../logger';

const CONFIG_INVALIDATE_CHANNEL = 'config:invalidate';
/** The one row holding every setting, as written before core's documents. */
const LEGACY_ROW_KEY = 'runtime_config';

/** One `document` setting per top-level config key. */
const SETTINGS_SCHEMA = defineSettings({
  version: { type: 'document' },
  setupComplete: { type: 'document' },
  preferences: { type: 'document' },
  personalization: { type: 'document' },
  modelProviders: { type: 'document', secretPaths: ['value.config.apiKey'] },
  'models.providers': {
    type: 'document',
    secretPaths: ['providers.config.apiKey'],
  },
  search: { type: 'document' },
  auth: { type: 'document', secretPaths: ['oidc.clientSecret'], adminOnly: true },
  modelRoles: { type: 'document' },
  scraping: { type: 'document', secretPaths: ['crawl4aiApiToken'] },
  /** Any other top-level key an admin has saved. */
  extra: { type: 'document' },
  /** State of core's settings assistant, read and written by core only. */
  'agent.builtin.settings': { type: 'string' },
  'agent.decisions.retentionDays': { type: 'int' },
  /** Outgoing-call address settings, read by core's `safeFetch`. */
  ...outboundSettingsDefinition,
});
/** Core's keys: not part of the app's config. */
const CORE_KEYS = new Set([
  'agent.builtin.settings',
  'agent.decisions.retentionDays',
  ...Object.keys(outboundSettingsDefinition),
]);
/** Keys whose value is not an object, stored as `{ value }`. */
const WRAPPED_KEYS = new Set(['version', 'setupComplete', 'modelProviders']);

type Documents = Record<string, Record<string, unknown>>;

function toDocuments(config: Record<string, unknown>): Documents {
  const docs: Documents = {};
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined || key === 'modelProviders') continue;
    if (!SETTINGS_SCHEMA.has(key) || key === 'extra') {
      docs.extra = { ...docs.extra, [key]: value };
    } else {
      docs[key] = WRAPPED_KEYS.has(key)
        ? { value }
        : (value as Record<string, unknown>);
    }
  }
  return docs;
}

function fromDocument(
  key: string,
  doc: Record<string, unknown>,
): Record<string, unknown> {
  if (key === 'extra') return doc;
  if (key === 'models.providers') return { modelProviders: doc.providers };
  return { [key]: WRAPPED_KEYS.has(key) ? doc.value : doc };
}

/**
 * Full paths of every secret-named field in a document, in core's form (array
 * positions are not part of a path). Provider field names vary by provider,
 * so the schema's fixed paths are not enough.
 */
function secretPathsOf(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => secretPathsOf(item, prefix));
  }
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => {
    const at = prefix ? `${prefix}.${key}` : key;
    return isSecretField(key) ? [at] : secretPathsOf(item, at);
  });
}

/**
 * Encrypts every secret-named field of a document, whoever writes it. Core's
 * settings routes and assistant declare no paths of their own, and core keeps a
 * masked value only at a declared path: any other would be saved as the mask.
 */
class SettingsStore extends CoreConfigManager {
  override setDocument(
    ...[key, doc, options]: Parameters<CoreConfigManager['setDocument']>
  ) {
    return super.setDocument(key, doc, {
      ...options,
      secretPaths: [
        ...SETTINGS_SCHEMA.getSecretPaths(key),
        ...secretPathsOf(doc),
      ],
    });
  }
}

function openStore() {
  const store = createDbConfigStore(getCoreDbClient());
  const settings = new SettingsStore({
    schema: SETTINGS_SCHEMA,
    store,
    // INFRA_CONFIG_LOCKED locks the infrastructure file, not these settings.
    env: { ...process.env, INFRA_CONFIG_LOCKED: 'false' },
    encryption: { ...encryptionOptions(), env: process.env },
  });
  return { store, settings };
}

class ConfigManager {
  configPath: string = path.join(
    getEnvOrFile('DATA_DIR') || process.cwd(),
    '/data/config.json',
  );
  configVersion = 1;
  currentConfig: Config = {
    version: this.configVersion,
    setupComplete: false,
    preferences: {},
    personalization: {},
    modelProviders: [],
    search: {
      searxngURL: '',
    },
  };
  uiConfigSections: UIConfigSections = {
    preferences: [
      {
        name: 'Theme',
        key: 'theme',
        type: 'select',
        options: [
          {
            name: 'Light',
            value: 'light',
          },
          {
            name: 'Dark',
            value: 'dark',
          },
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
    modelProviders: [],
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

  public providerSettings?: CoreConfigManager;
  /** The last `hydrateFromDatabase` could not read the settings. */
  public loadFailed = false;

  public getProviderStore() {
    if (!this.providerSettings) throw new Error('Provider settings not loaded');
    return createConfigManagerProviderStore(this.providerSettings);
  }

  private instanceId = crypto.randomUUID();
  private loaded = false;
  /** JSON of each document as the database holds it. */
  private stored = new Map<string, string>();
  /** Loads and writes run one at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor() {
    // Infrastructure settings are read when the app starts, not at first use.
    getBootstrapConfig();
    this.initializeFromEnv();
  }

  private isPostgresConfigBacked(): boolean {
    return getBootstrapConfig().dbBackend === 'postgres';
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Writes the documents that differ from the database, `lastKey` last. */
  private async persist(config: Config, lastKey?: string): Promise<void> {
    const changed = Object.entries(toDocuments(config))
      .filter(([key, doc]) => this.stored.get(key) !== JSON.stringify(doc))
      .sort(([a], [b]) => Number(a === lastKey) - Number(b === lastKey));
    if (changed.length === 0) return;

    const { settings } = openStore();
    for (const [key, doc] of changed) {
      assertNoBaoRefs(doc);
      await settings.setDocument(key, doc);
      this.stored.set(key, JSON.stringify(doc));
    }
  }

  private async load(): Promise<void> {
    await runMigrations();
    const { store, settings } = openStore();

    // Settings from before core's documents: the old row, then on SQLite the
    // old file. Each is read once and written back as documents. They are read
    // before the documents: whoever removes them has written the documents.
    const legacyRow = (await store.loadAll()).find(
      (row) => row.key === LEGACY_ROW_KEY,
    );
    await settings.load();

    const values: Record<string, unknown> = {};
    this.stored.clear();
    for (const key of SETTINGS_SCHEMA.keys) {
      if (key === 'modelProviders' || CORE_KEYS.has(key)) continue;
      const doc = settings.getDocument(key);
      if (!doc) continue;
      assertNoBaoRefs(doc);
      this.stored.set(key, JSON.stringify(doc));
      Object.assign(values, fromDocument(key, doc));
    }

    if (legacyRow) Object.assign(values, this.readLegacy(legacyRow.value));
    const legacyFile = this.isPostgresConfigBacked()
      ? null
      : this.readConfigFile();
    if (legacyFile !== null) {
      try {
        Object.assign(values, this.readLegacy(legacyFile));
      } catch (err) {
        if (err instanceof SyntaxError) {
          logger.error('Error parsing config file', {
            configPath: this.configPath,
            ...errorFields(err),
          });
        }
        throw err;
      }
    }

    const providerDocument = settings.getDocument('models.providers');
    const oldProviders = settings.getDocument('modelProviders');
    if (!providerDocument && oldProviders) {
      values.modelProviders = oldProviders.value;
    }
    const firstStart = this.stored.size === 0;
    this.currentConfig = this.migrateConfig({
      ...this.currentConfig,
      ...values,
    });
    this.initializeFromEnv();
    if (!providerDocument) {
      await settings.setDocument('models.providers', {
        providers: this.currentConfig.modelProviders,
      });
    }
    if (oldProviders) await settings.delete('modelProviders');
    this.providerSettings = settings;
    settings.onChange(() => {
      for (const key of SETTINGS_SCHEMA.keys) {
        if (key === 'modelProviders' || CORE_KEYS.has(key)) continue;
        const doc = settings.getDocument(key);
        if (!doc) {
          this.stored.delete(key);
          continue;
        }
        this.stored.set(key, JSON.stringify(doc));
        Object.assign(this.currentConfig, fromDocument(key, doc));
      }
      this.currentConfig.modelProviders =
        settings.getDocument<{ providers: ConfigModelProvider[] }>(
          'models.providers',
        )?.providers ?? [];
      void publishChannel(CONFIG_INVALIDATE_CHANNEL, {
        origin: this.instanceId,
        ts: Date.now(),
      }).catch((err) => {
        logger.warn('Failed to announce a provider change', errorFields(err));
      });
    });
    this.currentConfig.modelProviders =
      settings.getDocument<{ providers: ConfigModelProvider[] }>(
        'models.providers',
      )?.providers ?? [];

    // SQLite keeps providers found in the environment; PostgreSQL stores them
    // on the first start only, then with the next save.
    if (
      firstStart ||
      legacyRow ||
      legacyFile !== null ||
      !this.isPostgresConfigBacked()
    ) {
      await this.persist(this.currentConfig);
    }
    if (legacyRow) await store.remove(LEGACY_ROW_KEY);
    if (legacyFile !== null) this.retireConfigFile();

    this.loaded = true;
  }

  private readConfigFile(): string | null {
    try {
      return fs.readFileSync(this.configPath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      logger.error('Error reading config file', {
        configPath: this.configPath,
        ...errorFields(err),
      });
      throw err;
    }
  }

  private readLegacy(text: string): Record<string, unknown> {
    const saved = JSON.parse(text);
    assertNoBaoRefs(saved);
    return decryptSecretsInObject(saved, encryptionOptions());
  }

  /** Keeps the old file as the way back, never over an earlier one. */
  private retireConfigFile(): void {
    const backup = `${this.configPath}.before-core`;
    const target = fs.existsSync(backup) ? `${backup}.${Date.now()}` : backup;
    try {
      fs.renameSync(this.configPath, target);
    } catch (err) {
      // Another process moved it first.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  public async hydrateFromDatabase(forceReload = false): Promise<void> {
    try {
      await this.enqueue(async () => {
        if (!this.loaded || forceReload) await this.load();
      });
      this.loadFailed = false;

      if (this.isPostgresConfigBacked() && !this.unsubscribeInvalidation) {
        this.unsubscribeInvalidation = subscribeChannel<{ origin?: string }>(
          CONFIG_INVALIDATE_CHANNEL,
          (msg) => {
            if (msg?.origin === this.instanceId) return;
            void this.hydrateFromDatabase(true);
          },
        );
      }
    } catch (err) {
      this.loadFailed = true;
      logger.warn(
        'ConfigManager.hydrateFromDatabase fail-open (using local/env config)',
        errorFields(err),
      );
    }
  }

  /**
   * Applies `change` to a copy of the config and writes it. The copy in memory
   * is replaced only once the database holds it; a failed write rejects.
   */
  private commit<T>(topKey: string, change: (draft: Config) => T): Promise<T> {
    return this.enqueue(async () => {
      // Never write over settings that have not been read.
      if (!this.loaded) await this.load();
      const draft = structuredClone(this.currentConfig);
      const result = change(draft);
      await this.persist(draft, topKey);
      this.currentConfig = draft;
      await publishChannel(CONFIG_INVALIDATE_CHANNEL, {
        origin: this.instanceId,
        ts: Date.now(),
      }).catch((err) => {
        logger.warn(
          'Failed to announce a runtime config change',
          errorFields(err),
        );
      });
      return result;
    });
  }

  private migrateConfig(config: Config): Config {
    /* TODO: Add migrations */
    return config;
  }

  private initializeFromEnv() {
    /* providers section*/
    const providerConfigSections = getModelProvidersUIConfigSection();

    this.uiConfigSections.modelProviders = providerConfigSections;

    const newProviders: ConfigModelProvider[] = [];

    providerConfigSections.forEach((provider) => {
      const newProvider: ConfigModelProvider & { required?: string[] } = {
        id: crypto.randomUUID(),
        name: `${provider.name}`,
        type: provider.key,
        chatModels: [],
        embeddingModels: [],
        config: {},
        required: [],
        hash: '',
      };

      provider.fields.forEach((field) => {
        newProvider.config[field.key] =
          (field.env ? getEnvOrFile(field.env) : undefined) ||
          field.default ||
          '';

        if (field.required) newProvider.required?.push(field.key);
      });

      let configured = true;

      newProvider.required?.forEach((r) => {
        if (!newProvider.config[r]) {
          configured = false;
        }
      });

      if (configured) {
        const hash = hashObj(newProvider.config);
        newProvider.hash = hash;
        delete newProvider.required;

        const exists = this.currentConfig.modelProviders.find(
          (p) => p.hash === hash,
        );

        if (!exists) {
          newProviders.push(newProvider);
        }
      }
    });

    this.currentConfig.modelProviders.push(...newProviders);

    /* search section */
    this.uiConfigSections.search.forEach((f) => {
      if (f.env && !this.currentConfig.search[f.key]) {
        this.currentConfig.search[f.key] =
          getEnvOrFile(f.env) ?? f.default ?? '';
      }
    });
  }

  public getConfig<T = unknown>(key: string, defaultValue?: T): T {
    const nested = key.split('.');
    let obj: unknown = this.currentConfig;

    for (const part of nested) {
      if (obj == null || typeof obj !== 'object') return defaultValue as T;

      obj = (obj as Record<string, unknown>)[part];
    }

    return (obj === undefined ? defaultValue : obj) as T;
  }

  public async updateConfig(key: string, val: unknown): Promise<void> {
    if (isRedactedSecret(val)) return;
    if (key === 'modelProviders' || key.startsWith('modelProviders.')) {
      throw new Error('Manage providers through /api/providers');
    }

    const parents = key.split('.');
    const finalKey = parents.pop() ?? '';

    await this.commit(parents[0] ?? finalKey, (draft) => {
      let target: Record<string, unknown> = draft as unknown as Record<string, unknown>;
      for (const part of parents) {
        if (target[part] === null || typeof target[part] !== 'object') {
          target[part] = {};
        }

        target = target[part] as Record<string, unknown>;
      }

      // A masked value inside a saved object keeps the stored secret.
      target[finalKey] =
        val && typeof val === 'object' && !Array.isArray(val)
          ? mergeRedactedConfig(
              target[finalKey] as Record<string, unknown> | undefined,
              val as Record<string, unknown>,
            )
          : val;
    });
  }

  public isSetupComplete() {
    if (getEnvBool('AF_RSCH_SKIP_SETUP_WIZARD', false)) {
      return true;
    }
    return this.currentConfig.setupComplete;
  }

  public markSetupComplete() {
    return this.commit('setupComplete', (draft) => {
      draft.setupComplete = true;
    });
  }

  public getUIConfigSections(): UIConfigSections {
    return this.uiConfigSections;
  }

  public getCurrentConfig(): Config {
    return JSON.parse(JSON.stringify(this.currentConfig));
  }

  public getRedactedConfig(): Config {
    return redactFullConfig(this.getCurrentConfig(), this.uiConfigSections);
  }
}

const globalForConfig = globalThis as unknown as {
  __afRschConfigManager?: ConfigManager;
};

const configManager =
  globalForConfig.__afRschConfigManager ??
  (globalForConfig.__afRschConfigManager = new ConfigManager());

// Reads what is already loaded and never loads here: a load replaces the config
// in memory. After a failed load core refuses the call instead of guessing;
// before the first load it goes by the env vars.
setOutboundSettingsProvider(() => {
  const manager = configManager.providerSettings;
  if (manager) return configManagerOutboundSettings(manager);
  if (configManager.loadFailed) throw new Error('Settings could not be read');
  return {};
});

/**
 * What core's settings, agent and assistant routes share: the store, admin
 * sign-in by API key or session, the audit log and CSRF. `null` when the
 * settings could not be read.
 */
async function openSettingsRoutes(
  resource: string,
  subjectOf: (actor: RagActor) => string | null | undefined = (actor) =>
    actor.subject,
) {
  await configManager.hydrateFromDatabase(true);
  const manager = configManager.providerSettings;
  if (!manager) return null;
  const [
    { requireApiKeyOrSession },
    { getOidcConfig },
    { SESSION_COOKIE_NAME },
    { logAuditEvent },
  ] = await Promise.all([
    import('../auth/apiKeys'),
    import('../auth/config'),
    import('../auth/session'),
    import('../audit/logger'),
  ]);
  return {
    schema: SETTINGS_SCHEMA,
    manager,
    authorize: async (req: Request) => {
      const auth = await requireApiKeyOrSession(req);
      if (!auth.ok) return auth.response;
      return createActor({
        subject: subjectOf(auth.actor) ?? undefined,
        tenantId: auth.actor.tenantId,
        roles: [auth.actor.role],
        scopes: auth.actor.scopes ? [...auth.actor.scopes] : undefined,
        authMethod: auth.apiKey ? 'api_key' : 'session',
      });
    },
    audit: (entry: AuditEntryInput) =>
      logAuditEvent({
        actor: entry.actor ?? null,
        authMethod:
          (entry.authMethod as Parameters<
            typeof logAuditEvent
          >[0]['authMethod']) ?? 'local',
        resource,
        action: entry.action,
        summary: entry.summary ?? entry.action,
        outcome: 'success',
        tenantId: entry.tenantId ?? undefined,
      }),
    csrf: {
      sessionCookieName: SESSION_COOKIE_NAME,
      publicUrl: getOidcConfig().publicUrl || undefined,
      prefersBearer: false,
    },
  };
}

function settingsUnavailable(): Response {
  return apiError(503, 'service_unavailable', 'Settings service unavailable', {
    headers: { 'cache-control': 'no-store' },
  });
}

export async function handleSettingsRequest(
  request: Request,
): Promise<Response> {
  // Sessions carry `userId` only; API keys also carry `subject`.
  const options = await openSettingsRoutes(
    '/api/settings',
    (actor) => actor.userId ?? actor.subject,
  );
  if (!options) return settingsUnavailable();
  return createSettingsRoutes({ ...options, service: 'rsch' })(request);
}

export async function handleAgentsRequest(request: Request): Promise<Response> {
  const options = await openSettingsRoutes('/api/agents');
  if (!options) return settingsUnavailable();
  return createAgentDefinitionRoutes({
    agents: [SETTINGS_AGENT_DEFINITION],
    settings: options.manager,
    service: 'rsch',
    authorize: options.authorize,
    audit: options.audit,
    csrf: options.csrf,
  })(request);
}

export async function handleAssistantRequest(
  request: Request,
): Promise<Response> {
  const options = await openSettingsRoutes('/api/assistant');
  if (!options) return settingsUnavailable();
  const { agentModelRoles } = await import('../models/agentModelRoles');
  return createAssistantRoutes({
    ...options,
    service: 'rsch',
    db: getCoreDbClient(),
    modelRoles: agentModelRoles,
  })(request);
}

export default configManager;
