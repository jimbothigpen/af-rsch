'use client';

import { formatPageTitle } from '@agent-fabric/core/icons';
import { Message } from '@/components/ChatWindow';
import { Block } from '@/lib/types';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import crypto from 'crypto';
import { useParams, usePathname, useSearchParams } from 'next/navigation';
import { toast } from '@agent-fabric/core/ui';
import { getSuggestions } from '../actions';
import { MinimalProvider } from '../models/types';
import {
  getAutoMediaSearch,
  getMeasurementUnits,
  getSystemInstructions,
} from '../config/clientRegistry';
import { withMeasurementUnits } from '../config/measurementUnits';
import { applyPatch } from 'rfc6902';
import { Widget } from '@/components/ChatWindow';

export type Section = {
  message: Message;
  widgets: Widget[];
  parsedTextBlocks: string[];
  speechMessage: string;
  thinkingEnded: boolean;
  suggestions?: string[];
};

export type ThinkingLevelValue = 'auto' | 'off' | 'low' | 'medium' | 'high';

export type McpServerSummary = {
  id: string;
  name: string;
  scope: 'global_required' | 'global_optional' | 'user';
  enabled: boolean;
  effectiveDefault: boolean;
  allowedTools: string[];
};

type ChatContext = {
  messages: Message[];
  sections: Section[];
  chatHistory: [string, string][];
  files: File[];
  fileIds: string[];
  sources: string[];
  mcpServers: McpServerSummary[];
  mcpServerIds: string[];
  chatId: string | undefined;
  optimizationMode: string;
  reviewPlanFirst: boolean;
  disableTimeouts: boolean;
  piiScrub: boolean;
  thinkingLevel: ThinkingLevelValue;
  isMessagesLoaded: boolean;
  loading: boolean;
  notFound: boolean;
  messageAppeared: boolean;
  isReady: boolean;
  hasError: boolean;
  missingChatModel: boolean;
  chatModelProvider: ChatModelProvider;
  embeddingModelProvider: EmbeddingModelProvider;
  researchEnded: boolean;
  setResearchEnded: (ended: boolean) => void;
  setOptimizationMode: (mode: string) => void;
  setReviewPlanFirst: (enabled: boolean) => void;
  setDisableTimeouts: (enabled: boolean) => void;
  setPiiScrub: (enabled: boolean) => void;
  setThinkingLevel: (level: ThinkingLevelValue) => void;
  setSources: (sources: string[]) => void;
  setMcpServerIds: (ids: string[]) => void;
  refreshMcpServers: () => Promise<void>;
  setFiles: (files: File[]) => void;
  setFileIds: (fileIds: string[]) => void;
  sendMessage: (
    message: string,
    messageId?: string,
    rewrite?: boolean,
  ) => Promise<void>;
  rewrite: (messageId: string) => void;
  setChatModelProvider: (provider: ChatModelProvider) => void;
  setEmbeddingModelProvider: (provider: EmbeddingModelProvider) => void;
};

export interface File {
  fileName: string;
  fileExtension: string;
  fileId: string;
}

interface ChatModelProvider {
  key: string;
  providerId: string;
}

interface EmbeddingModelProvider {
  key: string;
  providerId: string;
}

const checkConfig = async (
  setChatModelProvider: (provider: ChatModelProvider) => void,
  setEmbeddingModelProvider: (provider: EmbeddingModelProvider) => void,
  setIsConfigReady: (ready: boolean) => void,
  setHasError: (hasError: boolean) => void,
  setMissingChatModel: (missing: boolean) => void,
) => {
  try {
    let chatModelKey = localStorage.getItem('chatModelKey');
    let chatModelProviderId = localStorage.getItem('chatModelProviderId');
    let embeddingModelKey = localStorage.getItem('embeddingModelKey');
    let embeddingModelProviderId = localStorage.getItem(
      'embeddingModelProviderId',
    );

    const res = await fetch(`/api/providers`, {
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (!res.ok) {
      throw new Error(
        `Provider fetching failed with status code ${res.status}`,
      );
    }

    const data = await res.json();
    const providers: MinimalProvider[] = Array.isArray(data?.providers)
      ? data.providers
      : [];

    const chatModelProvider =
      providers.find((p) => p.id === chatModelProviderId) ??
      providers.find((p) => p.chatModels.length > 0);

    const chatModel = chatModelProvider
      ? (chatModelProvider.chatModels.find((m) => m.key === chatModelKey) ??
        chatModelProvider.chatModels[0])
      : undefined;

    if (!chatModelProvider || !chatModel) {
      setMissingChatModel(true);
      setHasError(false);
      setIsConfigReady(false);
      return;
    }

    chatModelProviderId = chatModelProvider.id;
    chatModelKey = chatModel.key;

    localStorage.setItem('chatModelKey', chatModelKey);
    localStorage.setItem('chatModelProviderId', chatModelProviderId);

    setChatModelProvider({
      key: chatModelKey,
      providerId: chatModelProviderId,
    });

    const embeddingModelProvider =
      providers.find((p) => p.id === embeddingModelProviderId) ??
      providers.find((p) => p.embeddingModels.length > 0);

    const embeddingModel = embeddingModelProvider
      ? (embeddingModelProvider.embeddingModels.find(
          (m) => m.key === embeddingModelKey,
        ) ?? embeddingModelProvider.embeddingModels[0])
      : undefined;

    if (embeddingModelProvider && embeddingModel) {
      embeddingModelProviderId = embeddingModelProvider.id;
      embeddingModelKey = embeddingModel.key;
      localStorage.setItem('embeddingModelKey', embeddingModelKey);
      localStorage.setItem(
        'embeddingModelProviderId',
        embeddingModelProviderId,
      );
      setEmbeddingModelProvider({
        key: embeddingModelKey,
        providerId: embeddingModelProviderId,
      });
    } else {
      localStorage.removeItem('embeddingModelKey');
      localStorage.removeItem('embeddingModelProviderId');
      setEmbeddingModelProvider({ key: '', providerId: '' });
    }

    setMissingChatModel(false);
    setHasError(false);
    setIsConfigReady(true);
  } catch (err: unknown) {
    console.error('An error occurred while checking the configuration:', err);
    setIsConfigReady(false);
    setMissingChatModel(false);
    setHasError(true);
  }
};

const loadMessages = async (
  chatId: string,
  setMessages: (messages: Message[]) => void,
  setIsMessagesLoaded: (loaded: boolean) => void,
  chatHistory: React.MutableRefObject<[string, string][]>,
  setSources: (sources: string[]) => void,
  setMcpServerIds: (ids: string[]) => void,
  setNotFound: (notFound: boolean) => void,
  setFiles: (files: File[]) => void,
  setFileIds: (fileIds: string[]) => void,
) => {
  const res = await fetch(`/api/chats/${chatId}`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
    },
  });

  if (res.status === 404) {
    setNotFound(true);
    setIsMessagesLoaded(true);
    return;
  }

  const data = await res.json();

  const messages = data.messages as Message[];

  setMessages(messages);

  const history: [string, string][] = [];
  messages.forEach((msg) => {
    history.push(['human', msg.query]);

    const textParts: string[] = msg.responseBlocks
      .filter(
        (block): block is Block & { type: 'text' } => block.type === 'text',
      )
      .map((block) => block.data);

    // Include structured comparison tables / charts in assistant history so follow-ups
    // referencing table rows (e.g. prices or specs) retain full thread context.
    msg.responseBlocks.forEach((block) => {
      if (block.type === 'ui' && block.data?.kind === 'comparison_table') {
        const tbl = block.data;
        const cols = (tbl.columns || []).map(
          (c: { label?: string; key: string }) => c.label || c.key,
        );
        const rows = (tbl.rows || []).slice(0, 12).map((r: Record<string, unknown>) =>
          (tbl.columns || [])
            .map((c: { key: string }) => String(r[c.key] ?? ''))
            .join(' | '),
        );
        if (cols.length > 0 && rows.length > 0) {
          textParts.push(
            `[Table: ${tbl.title}]\n${cols.join(' | ')}\n${rows.join('\n')}`,
          );
        }
      }
    });

    const textBlocks = textParts.join('\n\n');

    if (textBlocks) {
      history.push(['assistant', textBlocks]);
    }
  });

  console.debug(new Date(), 'app:messages_loaded');

  const [firstMessage] = messages;
  if (firstMessage) {
    document.title = formatPageTitle(
      'af-rsch',
      firstMessage.query.substring(0, 30),
    );
  }

  const files = data.chat.files.map((file: { name: string; fileId: string }) => {
    return {
      fileName: file.name,
      fileExtension: file.name.split('.').pop(),
      fileId: file.fileId,
    };
  });

  setFiles(files);
  setFileIds(files.map((file: File) => file.fileId));

  chatHistory.current = history;
  setSources(data.chat.sources);
  if (Array.isArray(data.chat.mcpServerIds)) {
    setMcpServerIds(data.chat.mcpServerIds);
  }
  setIsMessagesLoaded(true);
};

export const chatContext = createContext<ChatContext>({
  chatHistory: [],
  chatId: '',
  fileIds: [],
  files: [],
  sources: [],
  mcpServers: [],
  mcpServerIds: [],
  hasError: false,
  missingChatModel: false,
  isMessagesLoaded: false,
  isReady: false,
  loading: false,
  messageAppeared: false,
  messages: [],
  sections: [],
  notFound: false,
  optimizationMode: 'auto',
  reviewPlanFirst: false,
  disableTimeouts: false,
  piiScrub: false,
  thinkingLevel: 'auto',
  chatModelProvider: { key: '', providerId: '' },
  embeddingModelProvider: { key: '', providerId: '' },
  researchEnded: false,
  rewrite: () => {},
  sendMessage: async () => {},
  setFileIds: () => {},
  setFiles: () => {},
  setSources: () => {},
  setMcpServerIds: () => {},
  refreshMcpServers: async () => {},
  setOptimizationMode: () => {},
  setReviewPlanFirst: () => {},
  setDisableTimeouts: () => {},
  setPiiScrub: () => {},
  setThinkingLevel: () => {},
  setChatModelProvider: () => {},
  setEmbeddingModelProvider: () => {},
  setResearchEnded: () => {},
});

export const ChatProvider = ({ children }: { children: React.ReactNode }) => {
  const params: { chatId: string } = useParams();
  const pathname = usePathname();

  const searchParams = useSearchParams();
  const initialMessage = pathname === '/' ? searchParams.get('q') : null;

  const [chatId, setChatId] = useState<string | undefined>(params.chatId);
  const [newChatCreated, setNewChatCreated] = useState(false);

  const [loading, setLoading] = useState(false);
  const [messageAppeared, setMessageAppeared] = useState(false);

  const [researchEnded, setResearchEnded] = useState(false);

  const chatHistory = useRef<[string, string][]>([]);
  const [messages, setMessages] = useState<Message[]>([]);

  const [files, setFiles] = useState<File[]>([]);
  const [fileIds, setFileIds] = useState<string[]>([]);

  const [sources, setSources] = useState<string[]>(['web']);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [mcpServerIds, setMcpServerIds] = useState<string[]>([]);
  const mcpDefaultsApplied = useRef(false);

  const refreshMcpServers = async () => {
    try {
      const res = await fetch('/api/mcp-servers');
      if (!res.ok) return;
      const data = await res.json();
      type RawMcpServer = {
        id: unknown;
        name: unknown;
        scope: McpServerSummary['scope'];
        enabled?: boolean;
        effectiveDefault?: boolean;
        allowedTools?: unknown;
      };
      const list: McpServerSummary[] = ((data.items || []) as RawMcpServer[])
        .filter((s) => s.enabled)
        .map((s) => ({
          id: String(s.id),
          name: String(s.name),
          scope: s.scope,
          enabled: Boolean(s.enabled),
          effectiveDefault: Boolean(s.effectiveDefault),
          allowedTools: Array.isArray(s.allowedTools) ? s.allowedTools : [],
        }));
      setMcpServers(list);
      if (!mcpDefaultsApplied.current && !params.chatId) {
        mcpDefaultsApplied.current = true;
        const defaultIds = list
          .filter((s) => s.scope === 'global_required' || s.effectiveDefault)
          .map((s) => s.id);
        setMcpServerIds(defaultIds);
      }
    } catch {
      // ignore fail-open
    }
  };

  useEffect(() => {
    refreshMcpServers();
    const onChanged = () => {
      refreshMcpServers();
    };
    window.addEventListener('af-rsch:mcp-servers-changed', onChanged);
    return () => {
      window.removeEventListener('af-rsch:mcp-servers-changed', onChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [optimizationMode, setOptimizationModeState] = useState('auto');
  const [reviewPlanFirst, setReviewPlanFirstState] = useState<boolean>(false);
  const [disableTimeouts, setDisableTimeoutsState] = useState<boolean>(false);
  const [piiScrub, setPiiScrubState] = useState<boolean>(false);
  const [thinkingLevel, setThinkingLevelState] =
    useState<ThinkingLevelValue>('auto');

  useEffect(() => {
    try {
      const savedMode = localStorage.getItem('optimizationMode');
      if (savedMode === 'speed' || savedMode === 'fast') {
        setOptimizationModeState('fast');
      } else if (
        savedMode === 'auto' ||
        savedMode === 'balanced' ||
        savedMode === 'quality' ||
        savedMode === 'deep'
      ) {
        setOptimizationModeState(savedMode);
      }
      const savedReview = localStorage.getItem('reviewPlanFirst');
      if (savedReview === 'true') setReviewPlanFirstState(true);
      const savedNoTimeout = localStorage.getItem('disableTimeouts');
      if (savedNoTimeout === 'true') setDisableTimeoutsState(true);
      const savedPii = localStorage.getItem('piiScrub');
      if (savedPii === 'true') setPiiScrubState(true);
      const savedThinking = localStorage.getItem('thinkingLevel');
      if (
        savedThinking === 'auto' ||
        savedThinking === 'off' ||
        savedThinking === 'low' ||
        savedThinking === 'medium' ||
        savedThinking === 'high'
      ) {
        setThinkingLevelState(savedThinking);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const setOptimizationMode = (mode: string) => {
    const normalized = mode === 'speed' ? 'fast' : mode;
    setOptimizationModeState(normalized);
    try {
      localStorage.setItem('optimizationMode', normalized);
    } catch {}
  };

  const setReviewPlanFirst = (enabled: boolean) => {
    setReviewPlanFirstState(enabled);
    try {
      localStorage.setItem('reviewPlanFirst', String(enabled));
    } catch {}
  };

  const setDisableTimeouts = (enabled: boolean) => {
    setDisableTimeoutsState(enabled);
    try {
      localStorage.setItem('disableTimeouts', String(enabled));
    } catch {}
  };

  const setPiiScrub = (enabled: boolean) => {
    setPiiScrubState(enabled);
    try {
      localStorage.setItem('piiScrub', String(enabled));
    } catch {}
  };

  const setThinkingLevel = (level: ThinkingLevelValue) => {
    setThinkingLevelState(level);
    try {
      localStorage.setItem('thinkingLevel', level);
    } catch {}
  };

  const [isMessagesLoaded, setIsMessagesLoaded] = useState(false);

  const [notFound, setNotFound] = useState(false);

  const [chatModelProvider, setChatModelProvider] = useState<ChatModelProvider>(
    {
      key: '',
      providerId: '',
    },
  );

  const [embeddingModelProvider, setEmbeddingModelProvider] =
    useState<EmbeddingModelProvider>({
      key: '',
      providerId: '',
    });

  const [isConfigReady, setIsConfigReady] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [missingChatModel, setMissingChatModel] = useState(false);
  const [isReady, setIsReady] = useState(false);

  const messagesRef = useRef<Message[]>([]);

  const sections = useMemo<Section[]>(() => {
    return messages.map((msg) => {
      const textBlocks: string[] = [];
      let speechMessage = '';
      let thinkingEnded = false;
      let suggestions: string[] = [];

      const sourceBlocks = msg.responseBlocks.filter(
        (block): block is Block & { type: 'source' } => block.type === 'source',
      );
      const sources = sourceBlocks.flatMap((block) => block.data);

      const widgetBlocks = msg.responseBlocks
        .filter((b) => b.type === 'widget')
        .map((b) => b.data) as Widget[];

      const escapeRawHtmlOutsideCode = (input: string): string => {
        // Split on fenced code blocks and inline code so code samples stay intact
        const parts = input.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
        return parts
          .map((part, idx) => {
            if (idx % 2 === 1) return part;
            // Escape all HTML tags except <think>, </think>, <uiblock ...>, and </uiblock>
            return part.replace(/<(?!\/?(?:think|uiblock)\b)([^>]+)>/gi, '&lt;$1&gt;');
          })
          .join('');
      };

      const escapeHtmlAttr = (val: string): string =>
        val
          .replace(/&/g, '&amp;')
          .replace(/"/g, '&quot;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');

      msg.responseBlocks.forEach((block) => {
        if (block.type === 'text') {
          let processedText = escapeRawHtmlOutsideCode(block.data).replace(
            /<\/think>\s*<think>/gi,
            '',
          );
          // Match pure numeric citations like [1] or [1, 2] without clobbering [text](url)
          const numericCitationRegex = /\[(\d+(?:\s*,\s*\d+)*)\](?!\()/g;
          const regex = /\[(\d+)\]/g;

          if (processedText.includes('<think>')) {
            const openThinkTag = processedText.match(/<think>/g)?.length || 0;
            const closeThinkTag =
              processedText.match(/<\/think>/g)?.length || 0;

            if (openThinkTag && !closeThinkTag) {
              processedText += '</think>';
            }
          }

          if (block.data.includes('</think>')) {
            thinkingEnded = true;
          }

          if (sources.length > 0) {
            processedText = processedText.replace(
              numericCitationRegex,
              (_, capturedContent: string) => {
                const numbers = capturedContent
                  .split(',')
                  .map((numStr) => numStr.trim());

                const linksHtml = numbers
                  .map((numStr) => {
                    const number = parseInt(numStr, 10);

                    if (isNaN(number) || number <= 0 || number > sources.length) {
                      return '';
                    }

                    const source = sources[number - 1];
                    const url = source?.metadata?.url;

                    if (url) {
                      return `<citation href="${escapeHtmlAttr(url)}">${numStr}</citation>`;
                    } else {
                      return '';
                    }
                  })
                  .join('');

                return linksHtml;
              },
            );
            speechMessage += block.data.replace(regex, '');
          } else {
            processedText = processedText.replace(numericCitationRegex, '');
            speechMessage += block.data.replace(regex, '');
          }

          textBlocks.push(processedText);
        } else if (block.type === 'suggestion') {
          suggestions = block.data;
        }
      });

      return {
        message: msg,
        parsedTextBlocks: textBlocks,
        speechMessage,
        thinkingEnded,
        suggestions,
        widgets: widgetBlocks,
      };
    });
  }, [messages]);

  const isReconnectingRef = useRef(false);
  const handledMessageEndRef = useRef<Set<string>>(new Set());

  const checkReconnect = useCallback(async () => {
    if (isReconnectingRef.current) return;

    setIsReady(true);
    console.debug(new Date(), 'app:ready');

    const lastMsg = messages.at(-1);
    if (lastMsg) {

      if (lastMsg.status === 'answering') {
        setLoading(true);
        setResearchEnded(false);
        setMessageAppeared(false);

        isReconnectingRef.current = true;

        const res = await fetch(`/api/streams/${lastMsg.backendId}/connections`, {
          method: 'POST',
        });

        if (!res.body) throw new Error('No response body');

        const reader = res.body?.getReader();
        const decoder = new TextDecoder('utf-8');

        let partialChunk = '';

        const messageHandler = getMessageHandler(lastMsg);

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;

            partialChunk += decoder.decode(value, { stream: true });

            try {
              const messages = partialChunk.split('\n');
              for (const msg of messages) {
                if (!msg.trim()) continue;
                const json = JSON.parse(msg);
                messageHandler(json);
              }
              partialChunk = '';
            } catch {
              console.warn('Incomplete JSON, waiting for next chunk...');
            }
          }
        } finally {
          isReconnectingRef.current = false;
        }
      }
    }
  }, [messages]);

  useEffect(() => {
    checkConfig(
      setChatModelProvider,
      setEmbeddingModelProvider,
      setIsConfigReady,
      setHasError,
      setMissingChatModel,
    );
  }, []);

  useEffect(() => {
    if (params.chatId && params.chatId !== chatId) {
      setChatId(params.chatId);
      setMessages([]);
      chatHistory.current = [];
      setFiles([]);
      setFileIds([]);
      setIsMessagesLoaded(false);
      setNotFound(false);
      setNewChatCreated(false);
    }
  }, [params.chatId, chatId]);

  useEffect(() => {
    if (
      chatId &&
      !newChatCreated &&
      !isMessagesLoaded &&
      messages.length === 0
    ) {
      loadMessages(
        chatId,
        setMessages,
        setIsMessagesLoaded,
        chatHistory,
        setSources,
        setMcpServerIds,
        setNotFound,
        setFiles,
        setFileIds,
      );
    } else if (!chatId) {
      setNewChatCreated(true);
      setIsMessagesLoaded(true);
      setChatId(globalThis.crypto?.randomUUID?.() ?? crypto.randomBytes(20).toString('hex'));
    }
  }, [chatId, isMessagesLoaded, newChatCreated, messages.length]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    if (isMessagesLoaded && isConfigReady && newChatCreated) {
      setIsReady(true);
      console.debug(new Date(), 'app:ready');
    } else if (isMessagesLoaded && isConfigReady && !newChatCreated) {
      checkReconnect();
    } else {
      setIsReady(false);
    }
  }, [isMessagesLoaded, isConfigReady, newChatCreated, checkReconnect]);

  const rewrite = (messageId: string) => {
    const index = messages.findIndex((msg) => msg.messageId === messageId);
    const messageToRewrite = messages[index];

    if (!messageToRewrite) return;

    setMessages((prev) => prev.slice(0, index));

    chatHistory.current = chatHistory.current.slice(0, index * 2);

    sendMessage(messageToRewrite.query, messageToRewrite.messageId, true);
  };

  useEffect(() => {
    if (isReady && initialMessage && isConfigReady) {
      if (!isConfigReady) {
        toast.error('Cannot send message before the configuration is ready');
        return;
      }
      sendMessage(initialMessage);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isConfigReady, isReady, initialMessage]);

  const getMessageHandler = (message: Message) => {
    const messageId = message.messageId;

    return async (
      data:
        | { type: 'error'; data: string }
        | { type: 'researchComplete' }
        | { type: 'block'; block: Block }
        | { type: 'updateBlock'; blockId: string; patch: Parameters<typeof applyPatch>[1] }
        | { type: 'messageEnd' },
    ) => {
      if (data.type === 'error') {
        toast.error(data.data);
        setLoading(false);
        setMessages((prev) =>
          prev.map((msg) =>
            msg.messageId === messageId
              ? { ...msg, status: 'error' as const }
              : msg,
          ),
        );
        return;
      }

      if (data.type === 'researchComplete') {
        setResearchEnded(true);
        if (
          message.responseBlocks.find(
            (b) => b.type === 'source' && b.data.length > 0,
          )
        ) {
          setMessageAppeared(true);
        }
      }

      if (data.type === 'block') {
        setMessages((prev) =>
          prev.map((msg) => {
            if (msg.messageId === messageId) {
              const exists = msg.responseBlocks.findIndex(
                (b) => b.id === data.block.id,
              );

              if (exists !== -1) {
                const existingBlocks = [...msg.responseBlocks];
                existingBlocks[exists] = data.block;

                return {
                  ...msg,
                  responseBlocks: existingBlocks,
                };
              }

              return {
                ...msg,
                responseBlocks: [...msg.responseBlocks, data.block],
              };
            }
            return msg;
          }),
        );

        if (
          (data.block.type === 'source' && data.block.data.length > 0) ||
          data.block.type === 'text' ||
          data.block.type === 'ui'
        ) {
          setMessageAppeared(true);
        }
      }

      if (data.type === 'updateBlock') {
        setMessages((prev) =>
          prev.map((msg) => {
            if (msg.messageId === messageId) {
              const updatedBlocks = msg.responseBlocks.map((block) => {
                if (block.id === data.blockId) {
                  const updatedBlock = JSON.parse(JSON.stringify(block));
                  applyPatch(updatedBlock, data.patch);
                  return updatedBlock;
                }
                return block;
              });
              return { ...msg, responseBlocks: updatedBlocks };
            }
            return msg;
          }),
        );
      }

      if (data.type === 'messageEnd') {
        if (handledMessageEndRef.current.has(messageId)) {
          return;
        }

        handledMessageEndRef.current.add(messageId);

        const currentMsg = messagesRef.current.find(
          (msg) => msg.messageId === messageId,
        );

        const newHistory: [string, string][] = [
          ...chatHistory.current,
          ['human', message.query],
          [
            'assistant',
            currentMsg?.responseBlocks.find((b) => b.type === 'text')?.data ||
              '',
          ],
        ];

        chatHistory.current = newHistory;

        setMessages((prev) =>
          prev.map((msg) =>
            msg.messageId === messageId
              ? { ...msg, status: 'completed' as const }
              : msg,
          ),
        );

        setLoading(false);

        const lastMsg = messagesRef.current[messagesRef.current.length - 1];

        const autoMediaSearch = getAutoMediaSearch();

        if (autoMediaSearch && lastMsg) {
          setTimeout(() => {
            document
              .getElementById(`search-images-${lastMsg.messageId}`)
              ?.click();

            document
              .getElementById(`search-videos-${lastMsg.messageId}`)
              ?.click();
          }, 200);
        }

        // Check if there are sources and no suggestions

        const hasSourceBlocks = currentMsg?.responseBlocks.some(
          (block) => block.type === 'source' && block.data.length > 0,
        );
        const hasSuggestions = currentMsg?.responseBlocks.some(
          (block) => block.type === 'suggestion',
        );

        if (hasSourceBlocks && !hasSuggestions) {
          const suggestions = await getSuggestions(newHistory);
          const suggestionBlock: Block = {
            id: crypto.randomBytes(7).toString('hex'),
            type: 'suggestion',
            data: suggestions,
          };

          setMessages((prev) =>
            prev.map((msg) => {
              if (msg.messageId === messageId) {
                return {
                  ...msg,
                  responseBlocks: [...msg.responseBlocks, suggestionBlock],
                };
              }
              return msg;
            }),
          );
        }
      }
    };
  };

  const sendMessage: ChatContext['sendMessage'] = async (
    message,
    messageId,
    rewrite = false,
  ) => {
    if (loading || !message) return;
    setLoading(true);
    setResearchEnded(false);
    setMessageAppeared(false);

    if (messages.length <= 1) {
      window.history.replaceState(null, '', `/c/${chatId}`);
    }

    messageId = messageId ?? crypto.randomBytes(7).toString('hex');
    const backendId = crypto.randomBytes(20).toString('hex');

    const newMessage: Message = {
      messageId,
      chatId: chatId!,
      backendId,
      query: message,
      responseBlocks: [],
      status: 'answering',
      createdAt: new Date(),
    };

    setMessages((prevMessages) => [...prevMessages, newMessage]);

    const messageIndex = messages.findIndex((m) => m.messageId === messageId);

    const res = await fetch('/api/chat-messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        content: message,
        message: {
          messageId: messageId,
          chatId: chatId!,
          content: message,
        },
        chatId: chatId!,
        files: fileIds,
        sources:
          mcpServerIds.length > 0 && !sources.includes('mcp')
            ? [...sources, 'mcp']
            : sources,
        mcpServerIds,
        optimizationMode: optimizationMode,
        reviewPlanFirst: reviewPlanFirst,
        disableTimeouts: disableTimeouts,
        history: rewrite
          ? chatHistory.current.slice(
              0,
              messageIndex === -1 ? undefined : messageIndex,
            )
          : chatHistory.current,
        chatModel: {
          key: chatModelProvider.key,
          providerId: chatModelProvider.providerId,
        },
        embeddingModel: {
          key: embeddingModelProvider.key,
          providerId: embeddingModelProvider.providerId,
        },
        systemInstructions: withMeasurementUnits(
          getSystemInstructions(),
          getMeasurementUnits(),
        ),
        piiScrub,
        thinkingLevel,
      }),
    });

    if (!res.body) throw new Error('No response body');

    const targetChatId = chatId!;
    const reader = res.body?.getReader();
    const decoder = new TextDecoder('utf-8');

    let partialChunk = '';
    let sawTerminal = false;

    const messageHandler = getMessageHandler(newMessage);

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const json = JSON.parse(trimmed);
      if (json?.type === 'keepalive') return;
      if (json?.type === 'messageEnd' || json?.type === 'error') {
        sawTerminal = true;
      }
      messageHandler(json);
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        partialChunk += decoder.decode(value, { stream: true });
        const lines = partialChunk.split('\n');
        partialChunk = lines.pop() ?? '';

        for (const line of lines) {
          try {
            processLine(line);
          } catch (error) {
            console.warn('Skipping malformed stream frame:', error);
          }
        }
      }

      if (partialChunk.trim()) {
        try {
          processLine(partialChunk);
        } catch (error) {
          console.warn('Incomplete trailing JSON frame on stream close:', error);
        }
      }
    } catch (streamErr) {
      console.warn(
        'Chat stream interrupted; reconciling persisted message from server...',
        streamErr,
      );
    }

    // If the proxy/browser closed a long-running stream before `messageEnd`,
    // poll `/api/chats/:chatId` until the backend finishes and hydrates the result.
    if (!sawTerminal && targetChatId) {
      const maxAttempts = 450; // up to 30 minutes at 4s intervals
      let reconciled = false;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const pollRes = await fetch(`/api/chats/${targetChatId}`, {
            method: 'GET',
            headers: { 'Content-Type': 'application/json' },
            cache: 'no-store',
          });

          if (pollRes.ok) {
            const pollData = await pollRes.json();
            const persisted = Array.isArray(pollData?.messages)
              ? pollData.messages.find(
                  (m: { messageId?: string }) => m.messageId === messageId,
                )
              : null;

            if (persisted) {
              const blocks: Block[] = Array.isArray(persisted.responseBlocks)
                ? persisted.responseBlocks
                : [];
              const nextStatus: 'answering' | 'completed' | 'error' =
                persisted.status === 'completed' || persisted.status === 'error'
                  ? persisted.status
                  : 'answering';

              if (blocks.length > 0) {
                setMessageAppeared(true);
              }

              setMessages((prev) =>
                prev.map((msg) =>
                  msg.messageId === messageId
                    ? {
                        ...msg,
                        responseBlocks:
                          blocks.length > 0 ? blocks : msg.responseBlocks,
                        status: nextStatus,
                      }
                    : msg,
                ),
              );

              if (nextStatus === 'completed' || nextStatus === 'error') {
                if (nextStatus === 'completed') {
                  const answerText = blocks
                    .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
                    .map((b) => b.data)
                    .join('\n');
                  chatHistory.current = [
                    ...chatHistory.current,
                    ['human', message],
                    ['assistant', answerText],
                  ];
                }
                setResearchEnded(true);
                setLoading(false);
                reconciled = true;
                break;
              }
            }
          }
        } catch (pollErr) {
          console.warn('Reconciliation poll failed, retrying...', pollErr);
        }

        await new Promise((resolve) => setTimeout(resolve, 4000));
      }

      if (!reconciled) {
        setLoading(false);
      }
    }
  };

  return (
    <chatContext.Provider
      value={{
        messages,
        sections,
        chatHistory: chatHistory.current,
        files,
        fileIds,
        sources,
        mcpServers,
        mcpServerIds,
        chatId,
        hasError,
        missingChatModel,
        isMessagesLoaded,
        isReady,
        loading,
        messageAppeared,
        notFound,
        optimizationMode,
        reviewPlanFirst,
        disableTimeouts,
        piiScrub,
        thinkingLevel,
        setFileIds,
        setFiles,
        setSources,
        setMcpServerIds,
        refreshMcpServers,
        setOptimizationMode,
        setReviewPlanFirst,
        setDisableTimeouts,
        setPiiScrub,
        setThinkingLevel,
        rewrite,
        sendMessage,
        setChatModelProvider,
        chatModelProvider,
        embeddingModelProvider,
        setEmbeddingModelProvider,
        researchEnded,
        setResearchEnded,
      }}
    >
      {children}
    </chatContext.Provider>
  );
};

export const useChat = () => {
  const ctx = useContext(chatContext);
  return ctx;
};
