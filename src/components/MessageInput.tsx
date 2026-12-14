import { cn } from '@/lib/utils';
import { ArrowUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import TextareaAutosize from 'react-textarea-autosize';
import AttachSmall from './MessageInputActions/AttachSmall';
import Optimization from './MessageInputActions/Optimization';
import PiiToggle from './MessageInputActions/PiiToggle';
import ThinkingLevel from './MessageInputActions/ThinkingLevel';
import VoiceInput from './MessageInputActions/VoiceInput';
import { useChat } from '@/lib/hooks/useChat';

const MessageInput = () => {
  const { loading, sendMessage } = useChat();

  const [copilotEnabled, setCopilotEnabled] = useState(false);
  const [message, setMessage] = useState('');
  const [textareaRows, setTextareaRows] = useState(1);
  const [mode, setMode] = useState<'multi' | 'single'>('single');

  if (textareaRows >= 2 && message && mode === 'single') {
    setMode('multi');
  } else if (!message && mode === 'multi') {
    setMode('single');
  }

  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeElement = document.activeElement;

      const isInputFocused =
        activeElement?.tagName === 'INPUT' ||
        activeElement?.tagName === 'TEXTAREA' ||
        activeElement?.hasAttribute('contenteditable');

      if (e.key === '/' && !isInputFocused) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  return (
    <form
      onSubmit={(e) => {
        if (loading) return;
        e.preventDefault();
        sendMessage(message);
        setMessage('');
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && !loading) {
          e.preventDefault();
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
      <TextareaAutosize
        ref={inputRef}
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onHeightChange={(height, props) => {
          setTextareaRows(Math.ceil(height / props.rowHeight));
        }}
        className="transition bg-transparent dark:placeholder:text-af-light-primary/50 placeholder:text-sm text-sm dark:text-af-light-primary resize-none focus:outline-none w-full px-2 max-h-24 lg:max-h-36 xl:max-h-48 flex-grow flex-shrink"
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
              setMessage((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
              inputRef.current?.focus();
            }}
          />
          <button
            disabled={message.trim().length === 0 || loading}
            className="bg-af-accent-500 text-af-light-primary disabled:text-af-dark-primary/50 dark:disabled:text-af-light-primary/50 hover:bg-opacity-85 transition duration-100 disabled:bg-af-light-200/50 dark:disabled:bg-af-light-primary/15 rounded-full p-2"
          >
            <ArrowUp className="bg-background" size={17} />
          </button>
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
                setMessage((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
                inputRef.current?.focus();
              }}
            />
          </div>
          <button
            disabled={message.trim().length === 0 || loading}
            className="bg-af-accent-500 text-af-light-primary disabled:text-af-dark-primary/50 dark:disabled:text-af-light-primary/50 hover:bg-opacity-85 transition duration-100 disabled:bg-af-light-200/50 dark:disabled:bg-af-light-primary/15 rounded-full p-2"
          >
            <ArrowUp className="bg-background" size={17} />
          </button>
        </div>
      )}
    </form>
  );
};

export default MessageInput;
