import { ArrowRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, Textarea } from '@agent-fabric/core/ui';
import Sources from './MessageInputActions/Sources';
import Optimization from './MessageInputActions/Optimization';
import Attach from './MessageInputActions/Attach';
import PiiToggle from './MessageInputActions/PiiToggle';
import ThinkingLevel from './MessageInputActions/ThinkingLevel';
import VoiceInput from './MessageInputActions/VoiceInput';
import { useChat } from '@/lib/hooks/useChat';
import ModelSelector from './MessageInputActions/ChatModelSelector';

const EmptyChatMessageInput = () => {
  const { sendMessage } = useChat();

  /* const [copilotEnabled, setCopilotEnabled] = useState(false); */
  const [message, setMessage] = useState('');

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

    focusInput();

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        sendMessage(message);
        setMessage('');
      }}
      onKeyDown={(e) => {
        if (
          e.key === 'Enter' &&
          !e.shiftKey &&
          e.target instanceof HTMLTextAreaElement
        ) {
          e.preventDefault();
          e.stopPropagation();
          sendMessage(message);
          setMessage('');
        }
      }}
      className="w-full"
    >
      <div className="flex flex-col bg-light-secondary dark:bg-dark-secondary px-3 pt-5 pb-3 rounded-2xl w-full border border-light-200 dark:border-dark-200 shadow-sm shadow-light-200/10 dark:shadow-af-dark-primary/20 transition-all duration-200 focus-within:border-light-300 dark:focus-within:border-dark-300">
        <Textarea
          aria-label="Message"
          value={message}
          onChange={(e) => {
            setMessage(e.target.value);
            e.target.style.height = 'auto';
            e.target.style.height = `${e.target.scrollHeight}px`;
          }}
          rows={2}
          wrapperClassName="w-full"
          className="resize-none max-h-24 lg:max-h-36 xl:max-h-48"
          placeholder="Ask anything..."
        />
        <div className="flex flex-row items-center justify-between mt-4">
          <Optimization />
          <div className="flex flex-row items-center space-x-2">
            <div className="flex flex-row items-center space-x-1">
              <ThinkingLevel />
              <PiiToggle />
              <Sources />
              <ModelSelector />
              <Attach />
              <VoiceInput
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
              disabled={message.trim().length === 0}
            >
              <ArrowRight size={17} />
            </Button>
          </div>
        </div>
      </div>
    </form>
  );
};

export default EmptyChatMessageInput;
