import { lintTools, type LintableMcpTool, type McpLintFinding } from '@agent-fabric/core/contract';
import { logger } from '@/lib/logger';
import { createAfRschMcpTools } from './server';

/**
 * These tools write (fetch a page, start or cancel a job) but are open to
 * `rsch:search:read` keys, so their `readOnlyHint` stays false.
 */
const WRITES_WITH_A_READ_SCOPE = new Set([
  'rsch_web_fetch',
  'rsch_research_start',
  'rsch_research_cancel',
]);
const READ_SCOPE_MESSAGE = 'readOnlyHint is false but the tool needs only a read scope';

function registeredTools(): LintableMcpTool[] {
  return createAfRschMcpTools({
    actor: { userId: 'contract', role: 'user', tenantId: 'default', groups: [], oidcEnabled: false },
  });
}

/** Findings of core's MCP contract linter, without the accepted ones above. */
export function mcpToolContractFindings(
  tools: readonly LintableMcpTool[] = registeredTools(),
): McpLintFinding[] {
  return lintTools(tools, 'af-rsch').filter(
    (f) => !(f.message === READ_SCOPE_MESSAGE && WRITES_WITH_A_READ_SCOPE.has(f.tool)),
  );
}

/** Logs each contract finding at server start. It does not stop the server. */
export function checkMcpToolContract(): void {
  for (const { tool, rule, message } of mcpToolContractFindings()) {
    logger.warn('MCP tool breaks the tool contract', { tool, rule, detail: message });
  }
}
