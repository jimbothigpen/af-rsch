import z from 'zod';
import { ResearchAction } from '../../types';
import { queryExternalMcpServers } from '@/lib/mcp/client';
import { SYSTEM_ADMIN_ACTOR } from '@/lib/rag/service';

const schema = z.object({
  query: z.string().min(1).describe('Concise query for external MCP sources.'),
  server: z
    .string()
    .optional()
    .describe('Optional external MCP server name filter.'),
});

const externalMcpSearchAction: ResearchAction<typeof schema> = {
  name: 'external_mcp_search',
  enabled: (config) =>
    config.sources.includes('mcp') &&
    config.classification.classification.skipSearch === false,
  schema,
  getToolDescription: () =>
    'Query configured external MCP servers (wiki, notes, issue trackers, internal tools).',
  getDescription: () =>
    'Query external MCP servers registered by the admin. Provide a concise query and optional server name filter.',
  execute: async (input, additionalConfig) => {
    const researchBlock = additionalConfig.session.getBlock(
      additionalConfig.researchBlockId,
    );
    if (researchBlock && researchBlock.type === 'research') {
      researchBlock.data.subSteps.push({
        id: crypto.randomUUID(),
        type: 'searching',
        searching: [`MCP: ${input.query}`],
      });
      additionalConfig.session.updateBlock(additionalConfig.researchBlockId, [
        {
          op: 'replace',
          path: '/data/subSteps',
          value: researchBlock.data.subSteps,
        },
      ]);
    }

    const actor = additionalConfig.ragActor || SYSTEM_ADMIN_ACTOR;
    const { chunks } = await queryExternalMcpServers(
      input.query,
      actor,
      input.server,
    );

    if (researchBlock && researchBlock.type === 'research') {
      researchBlock.data.subSteps.push({
        id: crypto.randomUUID(),
        type: 'search_results',
        reading: chunks,
      });
      additionalConfig.session.updateBlock(additionalConfig.researchBlockId, [
        {
          op: 'replace',
          path: '/data/subSteps',
          value: researchBlock.data.subSteps,
        },
      ]);
    }

    return {
      type: 'search_results',
      results: chunks,
    };
  },
};

export default externalMcpSearchAction;
