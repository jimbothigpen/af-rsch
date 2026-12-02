import path from 'node:path';
import fs from 'fs';
import { Config, ConfigModelProvider, UIConfigSections } from './types';
import { hashObj } from '../utils/hash';
import { getModelProvidersUIConfigSection } from '../models/providers';
import { getEnvBool, getEnvOrFile } from './env';
import {
  isRedactedSecret,
  mergeRedactedConfig,
  redactFullConfig,
  redactProvider,
} from './secrets';
import {
  decryptSecretsInObject,
  encryptSecretsInObject,
} from './crypto';
import { getBootstrapConfig } from './bootstrap';
import { dbRepo } from '../db/repository';
import { publishChannel, subscribeChannel } from '../cache';

const RUNTIME_CONFIG_DB_KEY = 'runtime_config';
const CONFIG_INVALIDATE_CHANNEL = 'config:invalidate';

class ConfigManager {
  configPath: string = path.join(
    process.env.DATA_DIR || process.cwd(),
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
        name: 'Measurement Unit',
        key: 'measureUnit',
        type: 'select',
        options: [
          {
            name: 'Imperial',
            value: 'Imperial',
          },
          {
            name: 'Metric',
            value: 'Metric',
          },
        ],
        required: false,
        description: 'Choose between Metric  and Imperial measurement unit.',
        default: 'Metric',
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
      {
        name: 'Show weather widget',
        key: 'showWeatherWidget',
        type: 'switch',
        required: false,
        description: 'Display the weather card on the home screen.',
        default: true,
        scope: 'client',
      },
      {
        name: 'Show news widget',
        key: 'showNewsWidget',
        type: 'switch',
        required: false,
        description: 'Display the recent news card on the home screen.',
        default: true,
        scope: 'client',
      },
      {
        name: 'Enable stock ticker widget in answers',
        key: 'showStockWidget',
        type: 'switch',
        required: false,
        description:
          'Fetch live Yahoo Finance stock quotes when the classifier detects a stock query.',
        default: false,
        scope: 'client',
      },
    ],
    personalization: [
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
        env: 'SEARXNG_API_URL',
      },
    ],
  };

  private instanceId = crypto.randomUUID();
  private hydratedFromDb = false;
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor() {
    this.initialize();
  }

  private initialize() {
    this.initializeConfig();
    this.initializeFromEnv();
  }

  private isPostgresConfigBacked(): boolean {
    return getBootstrapConfig().dbBackend === 'postgres';
  }

  private saveConfig() {
    if (this.isPostgresConfigBacked()) {
      const encrypted = encryptSecretsInObject(this.currentConfig);
      dbRepo
        .setAppConfig(RUNTIME_CONFIG_DB_KEY, encrypted, this.configVersion)
        .then(() =>
          publishChannel(CONFIG_INVALIDATE_CHANNEL, {
            origin: this.instanceId,
            ts: Date.now(),
          }),
        )
        .catch((err) => {
          console.error(
            'Failed to persist runtime config to PostgreSQL:',
            err instanceof Error ? err.message : err,
          );
        });
      return;
    }

    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const tmpPath = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.currentConfig, null, 2));
    fs.renameSync(tmpPath, this.configPath);
  }

  public async hydrateFromDatabase(forceReload = false): Promise<void> {
    if (!this.isPostgresConfigBacked()) return;
    if (this.hydratedFromDb && !forceReload) return;

    try {
      const stored = await dbRepo.getAppConfig<Config>(RUNTIME_CONFIG_DB_KEY);
      if (stored?.value) {
        const decrypted = decryptSecretsInObject(stored.value) as Config;
        this.currentConfig = this.migrateConfig({
          ...this.currentConfig,
          ...decrypted,
        });
        this.initializeFromEnv(false);
      } else {
        // First boot on Postgres: seed DB with current env-initialized config
        const encrypted = encryptSecretsInObject(this.currentConfig);
        await dbRepo.setAppConfig(
          RUNTIME_CONFIG_DB_KEY,
          encrypted,
          this.configVersion,
        );
      }

      this.hydratedFromDb = true;

      if (!this.unsubscribeInvalidation) {
        this.unsubscribeInvalidation = subscribeChannel(
          CONFIG_INVALIDATE_CHANNEL,
          (msg: any) => {
            if (msg?.origin === this.instanceId) return;
            this.hydrateFromDatabase(true).catch((err) => {
              console.warn(
                'Failed to reload runtime config on Redis invalidation:',
                err instanceof Error ? err.message : err,
              );
            });
          },
        );
      }
    } catch (err) {
      console.warn(
        'ConfigManager.hydrateFromDatabase fail-open (using local/env config):',
        err instanceof Error ? err.message : err,
      );
    }
  }

  private initializeConfig() {
    if (this.isPostgresConfigBacked()) {
      return;
    }

    const exists = fs.existsSync(this.configPath);
    if (!exists) {
      this.saveConfig();
    } else {
      try {
        this.currentConfig = JSON.parse(
          fs.readFileSync(this.configPath, 'utf-8'),
        );
      } catch (err) {
        if (err instanceof SyntaxError) {
          console.error(
            `Error parsing config file at ${this.configPath}:`,
            err,
          );
          console.log(
            'Loading default config and overwriting the existing file.',
          );
          fs.writeFileSync(
            this.configPath,
            JSON.stringify(this.currentConfig, null, 2),
          );
          return;
        } else {
          console.log('Unknown error reading config file:', err);
        }
      }

      this.currentConfig = this.migrateConfig(this.currentConfig);
    }
  }

  private migrateConfig(config: Config): Config {
    /* TODO: Add migrations */
    return config;
  }

  private initializeFromEnv(persist = true) {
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

    if (persist && !this.isPostgresConfigBacked()) {
      this.saveConfig();
    }
  }

  public getConfig(key: string, defaultValue?: any): any {
    const nested = key.split('.');
    let obj: any = this.currentConfig;

    for (let i = 0; i < nested.length; i++) {
      const part = nested[i];
      if (obj == null) return defaultValue;

      obj = obj[part];
    }

    return obj === undefined ? defaultValue : obj;
  }

  public updateConfig(key: string, val: any) {
    if (isRedactedSecret(val)) return;

    const parts = key.split('.');
    if (parts.length === 0) return;

    let target: any = this.currentConfig;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (target[part] === null || typeof target[part] !== 'object') {
        target[part] = {};
      }

      target = target[part];
    }

    const finalKey = parts[parts.length - 1];
    target[finalKey] = val;

    this.saveConfig();
  }

  public addModelProvider(type: string, name: string, config: any) {
    const newModelProvider: ConfigModelProvider = {
      id: crypto.randomUUID(),
      name,
      type,
      config,
      chatModels: [],
      embeddingModels: [],
      hash: hashObj(config),
    };

    this.currentConfig.modelProviders.push(newModelProvider);
    this.saveConfig();

    return newModelProvider;
  }

  public removeModelProvider(id: string) {
    const index = this.currentConfig.modelProviders.findIndex(
      (p) => p.id === id,
    );

    if (index === -1) return;

    this.currentConfig.modelProviders =
      this.currentConfig.modelProviders.filter((p) => p.id !== id);

    this.saveConfig();
  }

  public async updateModelProvider(id: string, name: string, config: any) {
    const provider = this.currentConfig.modelProviders.find((p) => {
      return p.id === id;
    });

    if (!provider) throw new Error('Provider not found');

    const providerFields = this.uiConfigSections.modelProviders.find(
      (s) => s.key === provider.type,
    )?.fields;

    const sanitizedIncoming = { ...config };
    if (
      'name' in sanitizedIncoming &&
      !providerFields?.some((f) => f.key === 'name')
    ) {
      delete sanitizedIncoming.name;
    }

    const mergedConfig = mergeRedactedConfig(
      provider.config,
      sanitizedIncoming,
      providerFields,
    );

    provider.name = name;
    provider.config = mergedConfig;
    provider.hash = hashObj(mergedConfig);

    this.saveConfig();

    return provider;
  }

  public addProviderModel(
    providerId: string,
    type: 'embedding' | 'chat',
    model: any,
  ) {
    const provider = this.currentConfig.modelProviders.find(
      (p) => p.id === providerId,
    );

    if (!provider) throw new Error('Invalid provider id');

    delete model.type;

    if (type === 'chat') {
      provider.chatModels.push(model);
    } else {
      provider.embeddingModels.push(model);
    }

    this.saveConfig();

    return model;
  }

  public removeProviderModel(
    providerId: string,
    type: 'embedding' | 'chat',
    modelKey: string,
  ) {
    const provider = this.currentConfig.modelProviders.find(
      (p) => p.id === providerId,
    );

    if (!provider) throw new Error('Invalid provider id');

    if (type === 'chat') {
      provider.chatModels = provider.chatModels.filter(
        (m) => m.key !== modelKey,
      );
    } else {
      provider.embeddingModels = provider.embeddingModels.filter(
        (m) => m.key != modelKey,
      );
    }

    this.saveConfig();
  }

  public isSetupComplete() {
    if (getEnvBool('AF_RSCH_SKIP_SETUP_WIZARD', false)) {
      return true;
    }
    return this.currentConfig.setupComplete;
  }

  public markSetupComplete() {
    if (!this.currentConfig.setupComplete) {
      this.currentConfig.setupComplete = true;
    }

    this.saveConfig();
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

  public redactProviderConfig(
    provider: ConfigModelProvider,
  ): ConfigModelProvider {
    return redactProvider(provider, this.uiConfigSections);
  }
}

const globalForConfig = globalThis as unknown as {
  __afRschConfigManager?: ConfigManager;
};

const configManager =
  globalForConfig.__afRschConfigManager ??
  (globalForConfig.__afRschConfigManager = new ConfigManager());

export default configManager;
