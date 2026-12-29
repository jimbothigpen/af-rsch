import type { AssistantRoutesOptions } from '@agent-fabric/core/agent';

import type BaseLLM from './base/llm';
import { toCoreChatModel } from './coreChatModel';
import ModelRegistry from './registry';
import { getModelRolesConfig, resolveRoleLLM, type ModelRoleName } from './roles';

/**
 * The model roles as core's assistant reads them. A role without a target has
 * no model, so core answers `no_model_for_role`.
 */
export const agentModelRoles: AssistantRoutesOptions['modelRoles'] = {
  resolveRole(key) {
    const role = key as ModelRoleName;
    const slot = getModelRolesConfig()[role];
    if (!slot?.enabled || slot.targets.length === 0) return undefined;
    // The default model is only used without targets, which is ruled out above.
    const noDefault = undefined as unknown as BaseLLM<Record<string, unknown>>;
    return toCoreChatModel(resolveRoleLLM(role, noDefault, new ModelRegistry()));
  },
};
