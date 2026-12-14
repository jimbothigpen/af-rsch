import {
  ModelRegistry as CoreModelRegistry,
  type ModelRegistryOptions,
} from '@agent-fabric/models/registry';
import { cacheDel, cacheGetOrSet } from '../cache';
import configManager from '../config';
import { getConfiguredModelProviders } from '../config/serverRegistry';
import { getActivePipelineTrace } from '../telemetry/traceCollector';

class ModelRegistry extends CoreModelRegistry {
  constructor(options: Partial<ModelRegistryOptions> = {}) {
    super({
      loadProviders: () => getConfiguredModelProviders(),
      saveProvider: (type, name, config) =>
        configManager.addModelProvider(type, name, config),
      removeProvider: (providerId) =>
        configManager.removeModelProvider(providerId),
      updateProvider: (providerId, name, config) =>
        configManager.updateModelProvider(providerId, name, config),
      addProviderModel: (providerId, type, model) =>
        configManager.addProviderModel(providerId, type, model),
      removeProviderModel: (providerId, type, modelKey) =>
        configManager.removeProviderModel(providerId, type, modelKey),
      cache: {
        getOrSet: (key, ttlSeconds, loader) =>
          cacheGetOrSet(key, ttlSeconds, loader),
        del: (key) => cacheDel(key),
      },
      getThinkingLevel: () => getActivePipelineTrace()?.thinkingLevel,
      ...options,
    });
  }
}

export { ModelRegistry };
export default ModelRegistry;
