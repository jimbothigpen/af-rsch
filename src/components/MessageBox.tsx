'use client';

import React, { MutableRefObject } from 'react';
import { Button } from '@agent-fabric/core/ui';
import { cn } from '@/lib/utils';
import {
  BookCopy,
  Disc3,
  Layers3,
  Loader2,
  Plus,
  CornerDownRight,
} from 'lucide-react';
import Markdown, { MarkdownToJSX, RuleType } from 'markdown-to-jsx';
import Copy from './MessageActions/Copy';
import CopyAgenticDigest from './MessageActions/CopyAgenticDigest';
import Rewrite from './MessageActions/Rewrite';
import SaveToResearchKB from './MessageActions/SaveToResearchKB';
import PipelineTrace from './MessageActions/PipelineTrace';
import ReadAloud from './MessageActions/ReadAloud';
import MessageSources from './MessageSources';
import SearchImages from './SearchImages';
import SearchVideos from './SearchVideos';
import ThinkBox from './ThinkBox';
import { useChat, Section } from '@/lib/hooks/useChat';
import Citation from './MessageRenderer/Citation';
import AssistantSteps from './AssistantSteps';
import { ResearchBlock, UIBlock } from '@/lib/types';
import Renderer from './Widgets/Renderer';
import CodeBlock from './MessageRenderer/CodeBlock';
import UIBlockRenderer from './GenerativeUI/UIBlockRenderer';
import MermaidBlock from './GenerativeUI/MermaidBlock';
import { validateRichUIBlock } from '@/lib/agents/deep/uiSchemas';

const ThinkTagProcessor = ({
  children,
  thinkingEnded,
}: {
  children: React.ReactNode;
  thinkingEnded: boolean;
}) => {
  return (
    <ThinkBox content={children as string} thinkingEnded={thinkingEnded} />
  );
};

const MessageBox = ({
  section,
  dividerRef,
  isLast,
}: {
  section: Section;
  sectionIndex: number;
  dividerRef?: MutableRefObject<HTMLDivElement | null>;
  isLast: boolean;
}) => {
  const {
    loading,
    sendMessage,
    rewrite,
    researchEnded,
    chatHistory,
  } = useChat();

  const parsedMessage = section.parsedTextBlocks.join('\n\n');
  const speechMessage = section.speechMessage || '';
  const thinkingEnded = section.thinkingEnded;

  const sourceBlocks = section.message.responseBlocks.filter(
    (block): block is typeof block & { type: 'source' } =>
      block.type === 'source',
  );

  const sources = sourceBlocks.flatMap((block) => block.data);

  const hasContent = section.parsedTextBlocks.length > 0;

  const contentUiBlocks = section.message.responseBlocks.filter(
    (block): block is UIBlock =>
      block.type === 'ui' &&
      block.data.kind !== 'plan' &&
      block.data.kind !== 'subagent_board',
  );
  const contentUiBlockMap = new Map(contentUiBlocks.map((b) => [b.id, b]));
  const inlineUiBlockIds = new Set<string>();
  const uiblockTagRe = /<uiblock\s+id="([^"]+)"/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = uiblockTagRe.exec(parsedMessage)) !== null) {
    const [, id] = tagMatch;
    if (id) inlineUiBlockIds.add(id);
  }
  const trailingUiBlocks = contentUiBlocks.filter(
    (b) => !inlineUiBlockIds.has(b.id),
  );

  const InlineUIBlock = ({ id }: { id?: string }) => {
    if (!id) return null;
    const block = contentUiBlockMap.get(id);
    if (!block) return null;
    return <UIBlockRenderer block={block} isLive={isLast && loading} />;
  };

  const markdownOverrides: MarkdownToJSX.Options = {
    renderRule(next, node, renderChildren, state) {
      if (node.type === RuleType.codeInline) {
        return `\`${node.text}\``;
      }

      if (node.type === RuleType.codeBlock) {
        const lang = (node.lang || '').trim().toLowerCase();
        if (lang === 'mermaid') {
          return (
            <MermaidBlock
              key={state.key}
              data={{
                kind: 'diagram',
                title: 'Diagram',
                code: node.text,
              }}
            />
          );
        }
        if (lang === 'af-ui') {
          try {
            const parsed = JSON.parse(node.text.trim());
            const validated = validateRichUIBlock(parsed);
            if (validated.ok) {
              return (
                <UIBlockRenderer
                  key={state.key}
                  block={{
                    id: `inline_${String(state.key)}`,
                    type: 'ui',
                    data: validated.data,
                  }}
                  isLive={isLast && loading}
                />
              );
            }
          } catch {
            // While streaming an incomplete af-ui JSON fence, show a sleek placeholder instead of raw JSON
            if (isLast && loading) {
              return (
                <div
                  key={state.key}
                  className="my-3 flex items-center gap-2 rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/60 dark:bg-dark-secondary/60 px-4 py-3 text-xs text-af-dark-primary/65 dark:text-af-light-primary/65"
                >
                  <Loader2 className="w-4 h-4 text-af-accent-500 animate-spin shrink-0" />
                  <span>Building interactive visual...</span>
                </div>
              );
            }
          }
        }
        return (
          <CodeBlock key={state.key} language={node.lang || ''}>
            {node.text}
          </CodeBlock>
        );
      }

      return next();
    },
    overrides: {
      think: {
        component: ThinkTagProcessor,
        props: {
          thinkingEnded: thinkingEnded,
        },
      },
      uiblock: {
        component: InlineUIBlock,
      },
      citation: {
        component: Citation,
      },
      script: { component: () => null },
      iframe: { component: () => null },
      object: { component: () => null },
      embed: { component: () => null },
      style: { component: () => null },
    },
  };

  return (
    <div className="space-y-6">
      <div className={'w-full pt-8 break-words'}>
        <h2 className="text-af-dark-primary dark:text-af-light-primary font-semibold tracking-tight text-2xl sm:text-3xl lg:w-9/12 leading-snug">
          {section.message.query}
        </h2>
      </div>

      <div className="flex flex-col space-y-9 lg:space-y-0 lg:flex-row lg:justify-between lg:space-x-9">
        <div
          ref={dividerRef}
          className="flex flex-col space-y-6 w-full lg:w-9/12"
        >
          {sources.length > 0 && (
            <div className="flex flex-col space-y-2">
              <div className="flex flex-row items-center space-x-2">
                <BookCopy className="text-af-dark-primary dark:text-af-light-primary" size={20} />
                <h3 className="text-af-dark-primary dark:text-af-light-primary font-medium text-xl">
                  Sources
                </h3>
              </div>
              <MessageSources sources={sources} />
            </div>
          )}

          {section.message.responseBlocks
            .filter(
              (block): block is UIBlock =>
                block.type === 'ui' &&
                (block.data.kind === 'plan' ||
                  block.data.kind === 'subagent_board'),
            )
            .map((uiBlock) => (
              <div key={uiBlock.id} className="flex flex-col space-y-2">
                <UIBlockRenderer block={uiBlock} isLive={isLast && loading} />
              </div>
            ))}

          {section.message.responseBlocks
            .filter(
              (block): block is ResearchBlock =>
                block.type === 'research' && block.data.subSteps.length > 0,
            )
            .map((researchBlock) => (
              <div key={researchBlock.id} className="flex flex-col space-y-2">
                <AssistantSteps
                  block={researchBlock}
                  status={section.message.status}
                  isLast={isLast}
                />
              </div>
            ))}

          {isLast &&
            loading &&
            !researchEnded &&
            !section.message.responseBlocks.some(
              (b) =>
                (b.type === 'research' && b.data.subSteps.length > 0) ||
                b.type === 'ui',
            ) && (
              <div className="flex items-center gap-2 p-3 rounded-lg bg-light-secondary dark:bg-dark-secondary border border-light-200 dark:border-dark-200">
                <Disc3 className="w-4 h-4 text-af-dark-primary dark:text-af-light-primary animate-spin" />
                <span className="text-sm text-af-dark-primary/70 dark:text-af-light-primary/70">
                  Brainstorming...
                </span>
              </div>
            )}

          {section.widgets.length > 0 && <Renderer widgets={section.widgets} />}

          <div className="flex flex-col space-y-2">
            {sources.length > 0 && (
              <div className="flex flex-row items-center space-x-2">
                <Disc3
                  className={cn(
                    'text-af-dark-primary dark:text-af-light-primary',
                    isLast && loading ? 'animate-spin' : 'animate-none',
                  )}
                  size={20}
                />
                <h3 className="text-af-dark-primary dark:text-af-light-primary font-medium text-xl">
                  Answer
                </h3>
              </div>
            )}

            {hasContent && (
              <>
                <Markdown
                  className={cn(
                    'prose prose-h1:mb-3 prose-h2:mb-2 prose-h2:mt-6 prose-h2:font-[800] prose-h3:mt-4 prose-h3:mb-1.5 prose-h3:font-[600] dark:prose-invert prose-p:leading-relaxed prose-pre:p-0 font-[400]',
                    'max-w-none break-words text-af-dark-primary dark:text-af-light-primary',
                  )}
                  options={markdownOverrides}
                >
                  {parsedMessage}
                </Markdown>
              </>
            )}

            {trailingUiBlocks.map((uiBlock) => (
              <UIBlockRenderer
                key={uiBlock.id}
                block={uiBlock}
                isLive={isLast && loading}
              />
            ))}

            {hasContent && (
              <>
                {loading && isLast ? null : (
                  <div className="flex flex-row items-center justify-between w-full text-af-dark-primary dark:text-af-light-primary py-4">
                    <div className="flex flex-row items-center -ml-2">
                      <Rewrite
                        rewrite={rewrite}
                        messageId={section.message.messageId}
                      />
                    </div>
                    <div className="flex flex-row items-center -mr-2">
                      <SaveToResearchKB
                        initialMessage={parsedMessage}
                        section={section}
                      />
                      <Copy initialMessage={parsedMessage} section={section} />
                      {section.message.agenticDigest && (
                        <CopyAgenticDigest digest={section.message.agenticDigest} />
                      )}
                      <ReadAloud text={speechMessage || parsedMessage} />
                    </div>
                  </div>
                )}

                {!(loading && isLast) && <PipelineTrace section={section} />}

                {isLast &&
                  section.suggestions &&
                  section.suggestions.length > 0 &&
                  hasContent &&
                  !loading && (
                    <div className="mt-6">
                      <div className="flex flex-row items-center space-x-2 mb-4">
                        <Layers3
                          className="text-af-dark-primary dark:text-af-light-primary"
                          size={20}
                        />
                        <h3 className="text-af-dark-primary dark:text-af-light-primary font-medium text-xl">
                          Related
                        </h3>
                      </div>
                      <div className="space-y-0">
                        {section.suggestions.map(
                          (suggestion: string, i: number) => (
                            <div key={i}>
                              <div className="h-px bg-light-200/40 dark:bg-dark-200/40" />
                              <Button
                                type="button"
                                variant="secondary"
                                onClick={() => sendMessage(suggestion)}
                                className="group w-full justify-start py-4 text-left"
                              >
                                <div className="flex items-center justify-between gap-3 w-full">
                                  <div className="flex flex-row space-x-3 items-center">
                                    <CornerDownRight
                                      size={15}
                                      className="group-hover:text-af-accent-500 transition-colors duration-200 flex-shrink-0"
                                    />
                                    <p className="text-sm text-af-dark-primary/70 dark:text-af-light-primary/70 group-hover:text-af-accent-500 transition-colors duration-200 leading-relaxed">
                                      {suggestion}
                                    </p>
                                  </div>
                                  <Plus
                                    size={16}
                                    className="text-af-dark-primary/40 dark:text-af-light-primary/40 group-hover:text-af-accent-500 transition-colors duration-200 flex-shrink-0"
                                  />
                                </div>
                              </Button>
                            </div>
                          ),
                        )}
                      </div>
                    </div>
                  )}
              </>
            )}
          </div>
        </div>

        {hasContent && (
          <div className="lg:sticky lg:top-20 flex flex-col items-center space-y-3 w-full lg:w-3/12 z-30 h-full pb-4">
            <SearchImages
              query={section.message.query}
              chatHistory={chatHistory}
              messageId={section.message.messageId}
            />
            <SearchVideos
              chatHistory={chatHistory}
              query={section.message.query}
              messageId={section.message.messageId}
            />
          </div>
        )}
      </div>
    </div>
  );
};

export default MessageBox;
