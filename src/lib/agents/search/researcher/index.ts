import { ActionOutput, ResearcherInput, ResearcherOutput } from '../types';
import { ActionRegistry } from './actions';
import { getResearcherPrompt } from '@/lib/prompts/search/researcher';
import SessionManager from '@/lib/session';
import { Message, ReasoningResearchBlock } from '@/lib/types';
import formatChatHistoryAsString from '@/lib/utils/formatHistory';
import { ToolCall } from '@/lib/models/types';
import { normalizeUrl } from '@/lib/utils/urlSecurity';
import UploadStore from '@/lib/uploads/store';
import { rerankItems } from '@/lib/models/reranker';
import { buildNativeMcpTools } from '@/lib/mcp/client';
import { SYSTEM_ADMIN_ACTOR } from '@/lib/rag/service';

class Researcher {
  async research(
    session: SessionManager,
    input: ResearcherInput,
  ): Promise<ResearcherOutput> {
    const actionOutput: ActionOutput[] = [];
    let maxIteration =
      input.config.mode === 'fast' || input.config.mode === 'speed'
        ? 2
        : input.config.mode === 'balanced'
          ? 6
          : 25;

    const actor = input.config.ragActor || SYSTEM_ADMIN_ACTOR;
    const nativeMcp = await buildNativeMcpTools(
      actor,
      input.config.mcpServerIds,
      input.config.sources.includes('mcp'),
    );
    if (
      (input.config.mode === 'fast' || input.config.mode === 'speed') &&
      nativeMcp.tools.length > 0
    ) {
      maxIteration = 3;
    }

    const baseTools = ActionRegistry.getAvailableActionTools({
      classification: input.classification,
      fileIds: input.config.fileIds,
      mode: input.config.mode,
      sources: input.config.sources,
    });
    // Prefer native MCP tools over the heuristic external_mcp_search wrapper when mounted
    const availableTools = [
      ...(nativeMcp.tools.length > 0
        ? baseTools.filter((t) => t.name !== 'external_mcp_search')
        : baseTools),
      ...nativeMcp.tools,
    ];

    const baseDescriptions = ActionRegistry.getAvailableActionsDescriptions({
      classification: input.classification,
      fileIds: input.config.fileIds,
      mode: input.config.mode,
      sources: input.config.sources,
    });
    const availableActionsDescription =
      nativeMcp.descriptions
        ? `${baseDescriptions}\n\nExternal MCP Tools (call directly with structured arguments):\n${nativeMcp.descriptions}`
        : baseDescriptions;

    const researchBlockId = crypto.randomUUID();

    session.emitBlock({
      id: researchBlockId,
      type: 'research',
      data: {
        subSteps: [],
      },
    });

    const agentMessageHistory: Message[] = [
      {
        role: 'user',
        content: `
          <conversation>
          ${formatChatHistoryAsString(input.chatHistory.slice(-10))}
           User: ${input.followUp} (Standalone question: ${input.classification.standaloneFollowUp})
           </conversation>
        `,
      },
    ];

    const preloadedFilesData =
      input.config.fileIds.length > 0
        ? await UploadStore.getFileDataAsync(input.config.fileIds)
        : [];

    for (let i = 0; i < maxIteration; i++) {
      const researcherPrompt = getResearcherPrompt(
        availableActionsDescription,
        input.config.mode === 'auto' ? 'balanced' : input.config.mode,
        i,
        maxIteration,
        input.config.fileIds,
        preloadedFilesData,
      );

      const actionStream = input.config.llm.streamText({
        messages: [
          {
            role: 'system',
            content: researcherPrompt,
          },
          ...agentMessageHistory,
        ],
        tools: availableTools,
      });

      const block = session.getBlock(researchBlockId);

      let reasoningEmitted = false;
      const reasoningId = crypto.randomUUID();

      const finalToolCalls: ToolCall[] = [];

      for await (const partialRes of actionStream) {
        if (partialRes.toolCallChunk.length > 0) {
          partialRes.toolCallChunk.forEach((tc) => {
            if (
              tc.name === '__reasoning_preamble' &&
              tc.arguments['plan'] &&
              !reasoningEmitted &&
              block &&
              block.type === 'research'
            ) {
              reasoningEmitted = true;

              block.data.subSteps.push({
                id: reasoningId,
                type: 'reasoning',
                reasoning: tc.arguments['plan'],
              });

              session.updateBlock(researchBlockId, [
                {
                  op: 'replace',
                  path: '/data/subSteps',
                  value: block.data.subSteps,
                },
              ]);
            } else if (
              tc.name === '__reasoning_preamble' &&
              tc.arguments['plan'] &&
              reasoningEmitted &&
              block &&
              block.type === 'research'
            ) {
              const subStepIndex = block.data.subSteps.findIndex(
                (step: any) => step.id === reasoningId,
              );

              if (subStepIndex !== -1) {
                const subStep = block.data.subSteps[
                  subStepIndex
                ] as ReasoningResearchBlock;
                subStep.reasoning = tc.arguments['plan'];
                session.updateBlock(researchBlockId, [
                  {
                    op: 'replace',
                    path: '/data/subSteps',
                    value: block.data.subSteps,
                  },
                ]);
              }
            }

            const existingIndex = finalToolCalls.findIndex(
              (ftc) => ftc.id === tc.id,
            );

            if (existingIndex !== -1) {
              finalToolCalls[existingIndex].arguments = tc.arguments;
            } else {
              finalToolCalls.push(tc);
            }
          });
        }
      }

      if (finalToolCalls.length === 0) {
        break;
      }

      if (finalToolCalls[finalToolCalls.length - 1].name === 'done') {
        break;
      }

      agentMessageHistory.push({
        role: 'assistant',
        content: '',
        tool_calls: finalToolCalls,
      });

      const actionResults: ActionOutput[] = await Promise.all(
        finalToolCalls.map(async (tc) => {
          if (nativeMcp.hasTool(tc.name)) {
            const researchBlock = session.getBlock(researchBlockId);
            const argPreview = Object.entries(tc.arguments || {})
              .slice(0, 3)
              .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
              .join(', ');
            if (researchBlock && researchBlock.type === 'research') {
              researchBlock.data.subSteps.push({
                id: crypto.randomUUID(),
                type: 'searching',
                searching: [
                  argPreview
                    ? `MCP ${tc.name} (${argPreview.slice(0, 80)})`
                    : `MCP ${tc.name}`,
                ],
              });
              session.updateBlock(researchBlock.id, [
                {
                  op: 'replace',
                  path: '/data/subSteps',
                  value: researchBlock.data.subSteps,
                },
              ]);
            }
            const res = await nativeMcp.executeTool(tc.name, tc.arguments || {});
            const looksEmpty =
              /\b0\s+(notes|results|items|matches)\b/i.test(res.content) ||
              /"notes"\s*:\s*\[\s*\]/i.test(res.content);
            const contentWithHint = looksEmpty
              ? `${res.content}\n[Hint: 0 items matched. Consider retrying with a single broader keyword or enabling semantic/AI search if the tool supports it.]`
              : res.content;
            return {
              type: 'search_results' as const,
              results:
                res.chunks.length > 0
                  ? res.chunks.map((c, idx) =>
                      idx === 0 ? { ...c, content: contentWithHint } : c,
                    )
                  : [
                      {
                        content: contentWithHint,
                        metadata: {
                          title: `${res.serverName || 'MCP'}: ${res.remoteToolName}`,
                          url: res.serverUrl || '',
                          mcpServer: res.serverName,
                          mcpTool: res.remoteToolName,
                        },
                      },
                    ],
            };
          }
          const single = await ActionRegistry.executeAll([tc], {
            llm: input.config.llm,
            embedding: input.config.embedding,
            session: session,
            researchBlockId: researchBlockId,
            fileIds: input.config.fileIds,
            mode: input.config.mode,
            ragActor: input.config.ragActor,
            ragCollection: input.config.ragCollection,
            domains: input.config.domains,
          });
          return single[0];
        }),
      );

      actionOutput.push(...actionResults);

      actionResults.forEach((action, i) => {
        agentMessageHistory.push({
          role: 'tool',
          id: finalToolCalls[i].id,
          name: finalToolCalls[i].name,
          content: JSON.stringify(action),
        });
      });
    }

    const searchResults = actionOutput
      .filter((a) => a.type === 'search_results')
      .flatMap((a) => a.results);

    const seenUrls = new Map<string, number>();
    const filteredSearchResults: typeof searchResults = [];

    for (const result of searchResults) {
      const normalized = result.metadata.url
        ? normalizeUrl(result.metadata.url)
        : '';

      if (normalized && seenUrls.has(normalized)) {
        const existingIndex = seenUrls.get(normalized)!;
        const existingResult = filteredSearchResults[existingIndex];
        filteredSearchResults[existingIndex] = {
          ...existingResult,
          content: `${existingResult.content}\n\n${result.content}`,
        };
      } else {
        if (normalized) {
          seenUrls.set(normalized, filteredSearchResults.length);
        }
        filteredSearchResults.push({ ...result });
      }
    }

    const { items: finalSearchResults } = await rerankItems(
      input.classification.standaloneFollowUp || input.followUp,
      filteredSearchResults,
      (r) => `${r.metadata.title || ''}\n${r.content || ''}`,
    );

    session.emitBlock({
      id: crypto.randomUUID(),
      type: 'source',
      data: finalSearchResults,
    });

    return {
      findings: actionOutput,
      searchFindings: finalSearchResults,
    };
  }
}

export default Researcher;
