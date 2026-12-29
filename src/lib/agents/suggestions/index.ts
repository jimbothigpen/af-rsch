import formatChatHistoryAsString from '@/lib/utils/formatHistory';
import { getSuggestionGeneratorPrompt } from '@/lib/prompts/suggestions';
import { ChatTurnMessage } from '@/lib/types';
import z from 'zod';
import BaseLLM from '@/lib/models/base/llm';

type SuggestionGeneratorInput = {
  chatHistory: ChatTurnMessage[];
};

const schema = z.object({
  suggestions: z
    .array(z.string())
    .describe('4 concise follow-up questions without speaker prefixes'),
});

function sanitizeSuggestion(raw: string): string {
  return raw
    .replace(/^\s*(?:<REDACTED_[A-Z_]+>|\[REDACTED[^\]]*\]|user|human|assistant|q\d+)\s*[:\-]\s*/gi, '')
    .replace(/^\s*[-*\d.)]+\s+/, '')
    .trim();
}

const generateSuggestions = async (
  input: SuggestionGeneratorInput,
  llm: BaseLLM<Record<string, unknown>>,
) => {
  const cleanedHistory: ChatTurnMessage[] = input.chatHistory
    .slice(-6)
    .map((m) => ({
      role: m.role,
      content: (m.content || '')
        .replace(/<think>[\s\S]*?<\/think>/g, '')
        .trim()
        .slice(0, 1500),
    }));

  const res = await llm.generateObject<z.infer<typeof schema>>({
    messages: [
      {
        role: 'system',
        content: getSuggestionGeneratorPrompt(),
      },
      {
        role: 'user',
        content: `<chat_history>\n${formatChatHistoryAsString(cleanedHistory)}\n</chat_history>`,
      },
    ],
    schema,
    options: {
      temperature: 0.2,
      maxTokens: 256,
    },
  });

  return (res.suggestions || [])
    .map(sanitizeSuggestion)
    .filter((s) => s.length > 0 && !/<REDACTED_/i.test(s))
    .slice(0, 5);
};

export default generateSuggestions;
