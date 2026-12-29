import z from 'zod';
import type { AgentTool } from '@agent-fabric/core/agent';
import ActionRegistry from '@/lib/agents/search/researcher/actions/registry';
import Scraper from '@/lib/scraper';
import type { NativeMcpToolset } from '@/lib/mcp/client';
import type { Tool } from '@/lib/models/types';
import { SourceRegistry } from './sourceRegistry';
import { JobScratchpad } from './scratchpad';
import type { SubagentState } from './types';

export const writeNoteToolSchema = z.object({
  key: z.string().describe('Short slug key for this note (e.g. benchmarks, pricing, verification).'),
  content: z.string().describe('Distilled markdown findings with [N] source citations.'),
});

export const readNoteToolSchema = z.object({
  key: z.string().describe('Scratchpad note key to read.'),
});

export const listNotesToolSchema = z.object({});

export const doneToolSchema = z.object({
  summary: z
    .string()
    .describe('Concise 2-5 sentence executive summary of what you found with [N] citations.'),
});

export interface SubagentToolContext {
  state: SubagentState;
  scratchpad: JobScratchpad;
  sourceRegistry: SourceRegistry;
  collectedSnippets: string[];
  emitBoardUpdate: () => void;
  signal: AbortSignal;
  /** Name of the tool the model called. */
  toolName: string;
  /** Text of the model's reply that carried the call. */
  cleanContent: string;
  finalSummary: string;
  wroteNoteKey: string | undefined;
  /** What ActionRegistry needs to run a search action. */
  actionConfig: Parameters<typeof ActionRegistry.execute>[2];
}

export interface SubagentToolResult {
  /** Content of the tool message answering the call. */
  content: string;
  finalSummary?: string;
  wroteNoteKey?: string;
  finished?: boolean;
}

type ToolArgs = Record<string, unknown> | undefined;

export function doneTool(
  args: ToolArgs,
  context: SubagentToolContext,
): SubagentToolResult {
  const parsed = doneToolSchema.safeParse(args || {});
  return {
    content: JSON.stringify({ ok: true }),
    finalSummary:
      (parsed.success ? parsed.data.summary : context.cleanContent) ||
      context.finalSummary ||
      'Research subagent completed.',
    finished: true,
  };
}

export async function writeNoteTool(
  args: ToolArgs,
  context: SubagentToolContext,
): Promise<SubagentToolResult> {
  const { state } = context;
  const parsed = writeNoteToolSchema.safeParse(args || {});
  const noteKey = parsed.success
    ? `${state.id}-${parsed.data.key}`
    : `subagent-${state.id}`;
  const noteContent = parsed.success
    ? parsed.data.content
    : String(args?.content || context.cleanContent || '');
  const saved = await context.scratchpad.writeNote(
    noteKey,
    noteContent,
    state.id,
    'note',
  );
  // Keep live summary updated so partial findings survive if wall-clock timeout hits
  state.scratchpadKey = saved.key;
  state.summary = noteContent.slice(0, 1200);
  return {
    content: JSON.stringify({ ok: true, key: saved.key }),
    wroteNoteKey: saved.key,
    finalSummary: context.finalSummary || noteContent.slice(0, 600),
  };
}

export function listNotesTool(
  _args: ToolArgs,
  context: SubagentToolContext,
): SubagentToolResult {
  return { content: JSON.stringify(context.scratchpad.listNotes()) };
}

export async function readNoteTool(
  args: ToolArgs,
  context: SubagentToolContext,
): Promise<SubagentToolResult> {
  const parsed = readNoteToolSchema.safeParse(args || {});
  const entry = parsed.success
    ? await context.scratchpad.readNote(parsed.data.key)
    : null;
  return {
    content: entry
      ? entry.content.slice(0, 8000)
      : JSON.stringify({ error: 'Note not found' }),
  };
}

/** Keeps the live summary filled until the subagent has written a note. */
function updatePartialSummary(context: SubagentToolContext): void {
  const { state, collectedSnippets, wroteNoteKey } = context;
  if (collectedSnippets.length > 0 && !wroteNoteKey) {
    state.summary = `Partial findings (${collectedSnippets.length} sources):\n${collectedSnippets.slice(0, 5).join('\n')}`.slice(0, 1200);
  }
}

export async function scrapeUrlTool(
  args: ToolArgs,
  context: SubagentToolContext,
): Promise<SubagentToolResult> {
  const { state, collectedSnippets } = context;
  // Direct zero-LLM scrape via Scraper (Crawl4AI/Fetch) to avoid extractor LLM fan-out storms
  const rawUrls = Array.isArray(args?.urls)
    ? args.urls
    : typeof args?.url === 'string'
      ? [args.url]
      : [];
  const urls = rawUrls
    .filter(
      (u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u.trim()),
    )
    .slice(0, 3);
  state.currentActivity = `Reading ${urls.length} page${urls.length === 1 ? '' : 's'}`;
  context.emitBoardUpdate();

  const scrapedLines: string[] = [];
  await Promise.all(
    urls.map(async (url: string) => {
      try {
        const scraped = await Scraper.scrape(url);
        const text = (scraped.content || '').trim();
        if (!text) return;
        const excerpt = text.slice(0, 4500);
        const cid = context.sourceRegistry.register({
          content: excerpt,
          metadata: {
            title: scraped.title || url,
            url,
          },
        });
        state.pagesRead += 1;
        const line = `[${cid}] ${scraped.title || url} (${url}):\n${excerpt}`;
        scrapedLines.push(line);
        if (collectedSnippets.length < 12) {
          collectedSnippets.push(`[${cid}] ${scraped.title || url}: ${excerpt.slice(0, 400)}`);
        }
      } catch (scrapeErr) {
        scrapedLines.push(
          `Failed to scrape ${url}: ${scrapeErr instanceof Error ? scrapeErr.message : String(scrapeErr)}`,
        );
      }
    }),
  );
  updatePartialSummary(context);
  return {
    content:
      scrapedLines.length > 0
        ? scrapedLines.join('\n\n---\n\n').slice(0, 12_000)
        : 'No content could be scraped from the provided URLs.',
  };
}

/** Delegate to ActionRegistry search/KB/MCP action */
export async function searchActionTool(
  args: ToolArgs,
  context: SubagentToolContext,
): Promise<SubagentToolResult> {
  const { state, collectedSnippets, toolName } = context;
  try {
    state.currentActivity = `Running ${toolName}`;
    context.emitBoardUpdate();

    const out = await ActionRegistry.execute(
      toolName,
      args || {},
      context.actionConfig,
    );

    if (out.type !== 'search_results') {
      return { content: JSON.stringify(out) };
    }

    const formatted: string[] = [];
    for (const chunk of out.results || []) {
      const cid = context.sourceRegistry.register(chunk);
      const title = chunk.metadata?.title || chunk.metadata?.url || `Source ${cid}`;
      const url = chunk.metadata?.url || '';
      const excerpt = (chunk.content || '').replace(/\s+/g, ' ').slice(0, 900);
      const line = `[${cid}] ${title}${url ? ` (${url})` : ''}: ${excerpt}`;
      formatted.push(line);
      if (collectedSnippets.length < 12) {
        collectedSnippets.push(line);
      }
    }
    updatePartialSummary(context);
    if (toolName === 'scrape_url') {
      state.pagesRead += (out.results || []).length;
    }
    return {
      content:
        formatted.length > 0
          ? formatted.join('\n\n').slice(0, 10_000)
          : 'No results found.',
    };
  } catch (toolErr) {
    return {
      content: JSON.stringify({
        error: toolErr instanceof Error ? toolErr.message : String(toolErr),
      }),
    };
  }
}

export interface BuildSubagentToolsOptions {
  state: SubagentState;
  scratchpad: JobScratchpad;
  sourceRegistry: SourceRegistry;
  collectedSnippets: string[];
  emitBoardUpdate: () => void;
  actionConfig: Parameters<typeof ActionRegistry.execute>[2];
  actionTools: Tool[];
  nativeMcp?: NativeMcpToolset;
  getRunState: () => {
    finalSummary: string;
    wroteNoteKey: string | undefined;
  };
  onWriteNote?: (key: string, finalSummary?: string) => void;
  onDone?: (finalSummary: string) => void;
}

/** Builds core `AgentTool` definitions for a research subagent. */
export function buildSubagentTools(options: BuildSubagentToolsOptions): AgentTool[] {
  const makeContext = (toolName: string, signal: AbortSignal): SubagentToolContext => {
    const { finalSummary, wroteNoteKey } = options.getRunState();
    return {
      state: options.state,
      scratchpad: options.scratchpad,
      sourceRegistry: options.sourceRegistry,
      collectedSnippets: options.collectedSnippets,
      emitBoardUpdate: options.emitBoardUpdate,
      signal,
      toolName,
      cleanContent: '',
      finalSummary,
      wroteNoteKey,
      actionConfig: options.actionConfig,
    };
  };

  const mappedActionTools: AgentTool[] = options.actionTools.map((tool) => {
    const schemaFields =
      tool.schema instanceof z.ZodType
        ? { inputSchema: tool.schema }
        : {
            inputSchema: z.record(z.string(), z.unknown()),
            parametersJsonSchema: tool.schema as unknown as Record<string, unknown>,
          };

    if (options.nativeMcp?.hasTool(tool.name)) {
      return {
        name: tool.name,
        description: tool.description,
        ...schemaFields,
        execute: async (args) => {
          try {
            options.state.currentActivity = `Calling ${tool.name}`;
            options.emitBoardUpdate();
            const res = await options.nativeMcp!.executeTool(
              tool.name,
              (args as Record<string, unknown>) || {},
            );
            const citedIds: number[] = [];
            for (const chunk of res.chunks) {
              const cid = options.sourceRegistry.register(chunk);
              citedIds.push(cid);
              const title = chunk.metadata?.title || `MCP ${cid}`;
              const excerpt = (chunk.content || '')
                .replace(/\s+/g, ' ')
                .slice(0, 900);
              const line = `[${cid}] ${title}: ${excerpt}`;
              if (options.collectedSnippets.length < 12) {
                options.collectedSnippets.push(line);
              }
            }
            const { wroteNoteKey } = options.getRunState();
            if (options.collectedSnippets.length > 0 && !wroteNoteKey) {
              options.state.summary = `Partial findings (${options.collectedSnippets.length} sources):\n${options.collectedSnippets.slice(0, 5).join('\n')}`.slice(0, 1200);
            }
            const prefix =
              citedIds.length > 0
                ? `[Citation ${citedIds.map((id) => `[${id}]`).join(', ')}]\n`
                : '';
            return `${prefix}${res.content}`.slice(0, 10_000);
          } catch (mcpErr: unknown) {
            return `MCP tool ${tool.name} failed: ${mcpErr instanceof Error ? mcpErr.message : String(mcpErr)}`;
          }
        },
      };
    }

    if (tool.name === 'scrape_url') {
      return {
        name: tool.name,
        description: tool.description,
        ...schemaFields,
        execute: async (args, toolCtx) =>
          (await scrapeUrlTool(args as ToolArgs, makeContext(tool.name, toolCtx.signal))).content,
      };
    }

    return {
      name: tool.name,
      description: tool.description,
      ...schemaFields,
      execute: async (args, toolCtx) =>
        (await searchActionTool(args as ToolArgs, makeContext(tool.name, toolCtx.signal))).content,
    };
  });

  const tools: AgentTool[] = [
    ...mappedActionTools,
    {
      name: 'write_note',
      description:
        'Save your distilled research findings to the shared job scratchpad with [N] citations.',
      inputSchema: writeNoteToolSchema,
      execute: async (args, toolCtx) => {
        const res = await writeNoteTool(
          args as ToolArgs,
          makeContext('write_note', toolCtx.signal),
        );
        if (res.wroteNoteKey) {
          options.onWriteNote?.(res.wroteNoteKey, res.finalSummary);
        }
        return res.content;
      },
    },
  ];

  if (options.state.specialist === 'fact_verifier') {
    tools.push(
      {
        name: 'list_notes',
        description: 'List existing scratchpad notes written by other subagents.',
        inputSchema: listNotesToolSchema,
        execute: (args, toolCtx) =>
          listNotesTool(args as ToolArgs, makeContext('list_notes', toolCtx.signal)).content,
      },
      {
        name: 'read_note',
        description: 'Read a scratchpad note by key to inspect claims to verify.',
        inputSchema: readNoteToolSchema,
        execute: async (args, toolCtx) =>
          (await readNoteTool(args as ToolArgs, makeContext('read_note', toolCtx.signal))).content,
      },
    );
  }

  tools.push({
    name: 'done',
    description: 'Finish this subagent task and return your concise summary.',
    inputSchema: doneToolSchema,
    execute: (args, toolCtx) => {
      const res = doneTool(args as ToolArgs, makeContext('done', toolCtx.signal));
      options.onDone?.(res.finalSummary || 'Research subagent completed.');
      return res.content;
    },
  });

  return tools;
}
