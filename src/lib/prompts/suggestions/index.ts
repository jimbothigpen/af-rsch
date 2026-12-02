export const getSuggestionGeneratorPrompt = () =>
  `Generate 4 concise, relevant follow-up questions the user might ask next based on the conversation.
Return JSON: {"suggestions": [string]}.
Output only plain questions—no speaker labels, no numbering, no placeholders.
Current date: ${new Date().toISOString().slice(0, 10)}`;

export const suggestionGeneratorPrompt = getSuggestionGeneratorPrompt();
