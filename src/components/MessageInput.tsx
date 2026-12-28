import { cn } from '@/lib/utils';
import { ArrowUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, Textarea } from '@agent-fabric/core/ui';
import AttachSmall from './MessageInputActions/AttachSmall';
import Optimization from './MessageInputActions/Optimization';
import PiiToggle from './MessageInputActions/PiiToggle';
import ThinkingLevel from './MessageInputActions/ThinkingLevel';
import VoiceInput from './MessageInputActions/VoiceInput';
import { useChat } from '@/lib/hooks/useChat';

const MessageInput = () => {
  const { loading, sendMessage } = useChat();

  const [message, setMessage] = useState('');
  const [textareaRows, setTextareaRows] = useState(1);
  const [mode, setMode] = useState<'multi' | 'single'>('single');

  if (textareaRows >= 2 && message && mode === 'single') {
    setMode('multi');
  } else if (!message && mode === 'multi') {
    setMode('single');
  }

  const formRef = useRef<HTMLFormElement | null>(null);
  const focusInput = () =>
    formRef.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus();

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeElement = document.activeElement;

      const isInputFocused =
        activeElement?.tagName === 'INPUT' ||
        activeElement?.tagName === 'TEXTAREA' ||
        activeElement?.hasAttribute('contenteditable');

      if (e.key === '/' && !isInputFocused) {
        e.preventDefault();
        focusInput();
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        if (loading) return;
        sendMessage(message);
        setMessage('');
      }}
      onKeyDown={(e) => {
        if (
          e.key === 'Enter' &&
          !e.shiftKey &&
          !loading &&
          e.target instanceof HTMLTextAreaElement
        ) {
          e.preventDefault();
          e.stopPropagation();
          sendMessage(message);
          setMessage('');
        }
      }}
      className={cn(
        'relative bg-light-secondary dark:bg-dark-secondary p-4 flex items-center overflow-visible border border-light-200 dark:border-dark-200 shadow-sm shadow-light-200/10 dark:shadow-af-dark-primary/20 transition-all duration-200 focus-within:border-light-300 dark:focus-within:border-dark-300',
        mode === 'multi' ? 'flex-col rounded-2xl' : 'flex-row rounded-full',
      )}
    >
      {mode === 'single' && <AttachSmall />}
      <Textarea
        aria-label="Message"
        rows={textareaRows}
        value={message}
        onChange={(e) => {
          setMessage(e.target.value);
          e.target.style.height = 'auto';
          const rowHeight =
            parseFloat(getComputedStyle(e.target).lineHeight) || 20;
          const rows = Math.max(
            1,
            Math.ceil((e.target.scrollHeight - 16) / rowHeight),
          );
          setTextareaRows(rows);
          e.target.style.height = `${e.target.scrollHeight}px`;
        }}
        wrapperClassName="flex-grow flex-shrink w-full"
        className="resize-none max-h-24 lg:max-h-36 xl:max-h-48"
        placeholder="Ask a follow-up"
      />
      {mode === 'single' && (
        <div className="flex items-center space-x-1">
          <Optimization placement="top" />
          <ThinkingLevel />
          <PiiToggle />
          <VoiceInput
            disabled={loading}
            onTranscript={(text) => {
              setMessage((prev) =>
                prev.trim() ? `${prev.trim()} ${text}` : text,
              );
              focusInput();
            }}
          />
          <Button
            type="submit"
            variant="primary"
            size="sm"
            aria-label="Send message"
            disabled={message.trim().length === 0 || loading}
          >
            <ArrowUp size={17} />
          </Button>
        </div>
      )}
      {mode === 'multi' && (
        <div className="flex flex-row items-center justify-between w-full pt-2">
          <div className="flex items-center space-x-1">
            <AttachSmall />
            <Optimization placement="top" />
            <ThinkingLevel />
            <PiiToggle />
            <VoiceInput
              disabled={loading}
              onTranscript={(text) => {
                setMessage((prev) =>
                  prev.trim() ? `${prev.trim()} ${text}` : text,
                );
                focusInput();
              }}
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            aria-label="Send message"
            disabled={message.trim().length === 0 || loading}
          >
            <ArrowUp size={17} />
          </Button>
        </div>
      )}
    </form>
  );
};

export default MessageInput;
