import { ChatTurnMessage } from '../types';

export function stripThinkingBlocks(text: string): string {
  if (!text) return '';
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  // Handle models whose prompt template injects <think> so the completion starts mid-thought and emits an orphan </think>
  if (/<\/think>/i.test(cleaned) && !/<think>/i.test(cleaned)) {
    cleaned = cleaned.replace(/^[\s\S]*?<\/think>\s*/i, '');
  }
  return cleaned
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function sanitizeChatHistory(
  history: ChatTurnMessage[],
  maxTurnChars?: number,
): ChatTurnMessage[] {
  return (history || [])
    .map((message) => {
      let content =
        message.role === 'assistant'
          ? stripThinkingBlocks(message.content)
          : (message.content || '').trim();
      if (maxTurnChars && content.length > maxTurnChars) {
        content = content.slice(0, maxTurnChars).trimEnd() + '…';
      }
      return { ...message, content };
    })
    .filter((message) => message.content.length > 0);
}

const formatChatHistoryAsString = (
  history: ChatTurnMessage[],
  options?: {
    maxTurns?: number;
    maxTurnChars?: number;
    maxTotalChars?: number;
  },
) => {
  const maxTurns = options?.maxTurns ?? 8;
  const maxTurnChars = options?.maxTurnChars ?? 1200;
  const maxTotalChars = options?.maxTotalChars ?? 4000;

  const cleaned = sanitizeChatHistory(
    (history || []).slice(-maxTurns),
    maxTurnChars,
  );

  const lines = cleaned.map(
    (message) =>
      `${message.role === 'assistant' ? 'AI' : 'User'}: ${message.content}`,
  );

  // Keep the most recent turns within maxTotalChars so small-batch models
  // (e.g. System-1 classifiers and tiny utility models) never overflow.
  const kept: string[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (kept.length > 0 && total + line.length + 1 > maxTotalChars) {
      break;
    }
    kept.unshift(
      line.length > maxTotalChars
        ? line.slice(0, maxTotalChars).trimEnd() + '…'
        : line,
    );
    total += line.length + 1;
  }

  return kept.join('\n');
};

export default formatChatHistoryAsString;
