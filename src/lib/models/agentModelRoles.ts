import type { ServiceAgentsOptions } from '@agent-fabric/core/agent';
import { RerankerClient } from '@agent-fabric/models';

import type BaseLLM from './base/llm';
import { toCoreChatModel } from './coreChatModel';
import ModelRegistry from './registry';
import {
  getModelRolesConfig,
  resolveGatewayEndpoint,
  resolveRoleLLM,
  type ModelRoleName,
} from './roles';

/**
 * The model roles as core's agents read them. A role without a target has
 * no model, so core answers `no_model_for_role`.
 */
export const agentModelRoles: NonNullable<ServiceAgentsOptions['modelRoles']> = {
  // Says whether `pii_guard` has a model, which the agent then calls.
  getSlot: (key) => getModelRolesConfig()[key as ModelRoleName],
  resolveRole(key) {
    const role = key as ModelRoleName;
    const slot = getModelRolesConfig()[role];
    if (!slot?.enabled || slot.targets.length === 0) return undefined;
    // The default model is only used without targets, which is ruled out above.
    const noDefault = undefined as unknown as BaseLLM<Record<string, unknown>>;
    return toCoreChatModel(resolveRoleLLM(role, noDefault, new ModelRegistry()));
  },
  resolveReranker() {
    const slot = getModelRolesConfig().reranker;
    if (!slot?.enabled) return undefined;
    const targets = slot.targets.flatMap((target) => {
      const endpoint = resolveGatewayEndpoint(target, target.timeoutMs ?? 15_000);
      return endpoint
        ? [
            {
              baseUrl: endpoint.baseURL,
              model: endpoint.modelKey,
              headers: endpoint.headers,
              apiKey: endpoint.apiKey,
            },
          ]
        : [];
    });
    return targets.length > 0 ? new RerankerClient({ targets }) : undefined;
  },
};
