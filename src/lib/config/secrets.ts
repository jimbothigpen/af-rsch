import type {
  Config,
  ConfigModelProvider,
  UIConfigField,
  UIConfigSections,
} from './types';

export const REDACTED_SECRET = '********';

const SECRET_KEY_PATTERN =
  /(password|passwd|secret|apikey|api_key|token|private_?key|authorization)/i;

export function isRedactedSecret(value: unknown): boolean {
  return value === REDACTED_SECRET;
}

export function isSecretField(
  key: string,
  fields?: UIConfigField[],
): boolean {
  if (fields) {
    const matched = fields.find((f) => f.key === key);
    if (matched) {
      return matched.type === 'password';
    }
  }
  return SECRET_KEY_PATTERN.test(key);
}

export function redactConfigObject(
  config: Record<string, any>,
  fields?: UIConfigField[],
): Record<string, any> {
  if (!config || typeof config !== 'object') return config;

  const redacted: Record<string, any> = {};
  for (const [key, value] of Object.entries(config)) {
    if (
      isSecretField(key, fields) &&
      typeof value === 'string' &&
      value.length > 0
    ) {
      redacted[key] = REDACTED_SECRET;
    } else if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      redacted[key] = redactConfigObject(value);
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

export function mergeRedactedConfig(
  existing: Record<string, any> | undefined,
  incoming: Record<string, any>,
  fields?: UIConfigField[],
): Record<string, any> {
  if (!incoming || typeof incoming !== 'object') return incoming;
  const prev = existing && typeof existing === 'object' ? existing : {};
  const merged: Record<string, any> = {};

  for (const [key, value] of Object.entries(incoming)) {
    if (isSecretField(key, fields) && isRedactedSecret(value)) {
      if (key in prev) {
        merged[key] = prev[key];
      }
    } else if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      merged[key] = mergeRedactedConfig(prev[key], value);
    } else {
      merged[key] = value;
    }
  }

  return merged;
}

export function redactProvider(
  provider: ConfigModelProvider,
  sections?: UIConfigSections,
): ConfigModelProvider {
  const providerFields = sections?.modelProviders.find(
    (s) => s.key === provider.type,
  )?.fields;

  return {
    ...provider,
    config: redactConfigObject(provider.config, providerFields),
  };
}

export function redactFullConfig(
  config: Config,
  sections: UIConfigSections,
): Config {
  const base = redactConfigObject(config as Record<string, any>) as Config;
  return {
    ...base,
    preferences: redactConfigObject(config.preferences, sections.preferences),
    personalization: redactConfigObject(
      config.personalization,
      sections.personalization,
    ),
    search: redactConfigObject(config.search, sections.search),
    modelProviders: (config.modelProviders || []).map((mp) =>
      redactProvider(mp, sections),
    ),
  };
}
