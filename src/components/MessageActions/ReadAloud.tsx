'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@agent-fabric/core/ui';
import { Loader2, StopCircle, Volume2 } from 'lucide-react';
import { toast } from 'sonner';

function cleanSpeechText(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[(\d+)\]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`#>~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const ReadAloud = ({ text }: { text: string }) => {
  const [status, setStatus] = useState<'idle' | 'loading' | 'playing'>('idle');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cleanup = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (audioRef.current) {
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
      audioRef.current = null;
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore browser speech cancel errors
      }
    }
  };

  useEffect(() => {
    return () => {
      cleanup();
    };
  }, []);

  const stop = () => {
    cleanup();
    setStatus('idle');
  };

  const speakWithBrowser = (cleaned: string): boolean => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return false;
    }
    const synth = window.speechSynthesis;
    const voices = synth.getVoices?.() || [];
    if (voices.length === 0) {
      return false;
    }
    try {
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(cleaned);
      utterance.onend = () => setStatus('idle');
      utterance.onerror = () => {
        setStatus('idle');
        toast.error('Browser speech synthesis failed');
      };
      setStatus('playing');
      synth.speak(utterance);
      return true;
    } catch {
      return false;
    }
  };

  const start = async () => {
    const cleaned = cleanSpeechText(text);
    if (!cleaned) return;

    cleanup();
    setStatus('loading');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: cleaned }),
        signal: controller.signal,
      });

      if (res.ok) {
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        objectUrlRef.current = url;
        const audio = new Audio(url);
        audioRef.current = audio;

        audio.onended = () => {
          cleanup();
          setStatus('idle');
        };
        audio.onerror = () => {
          cleanup();
          setStatus('idle');
          toast.error('Unable to play synthesized audio');
        };

        await audio.play();
        setStatus('playing');
        return;
      }

      // Fall back to browser speech synthesis when server TTS is unavailable
      if (!speakWithBrowser(cleaned)) {
        setStatus('idle');
        toast.error('Text-to-speech is unavailable');
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        setStatus('idle');
        return;
      }
      if (!speakWithBrowser(cleaned)) {
        setStatus('idle');
        toast.error('Text-to-speech failed');
      }
    }
  };

  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      onClick={() => {
        if (status === 'idle') {
          start();
        } else {
          stop();
        }
      }}
      title={
        status === 'loading'
          ? 'Generating speech... (click to cancel)'
          : status === 'playing'
            ? 'Stop reading aloud'
            : 'Read aloud'
      }
      aria-label={status === 'idle' ? 'Read aloud' : 'Stop reading aloud'}
      className="rounded-full p-2"
    >
      {status === 'loading' ? (
        <Loader2 size={16} className="animate-spin" aria-hidden="true" />
      ) : status === 'playing' ? (
        <StopCircle size={16} className="text-af-accent-500" aria-hidden="true" />
      ) : (
        <Volume2 size={16} aria-hidden="true" />
      )}
    </Button>
  );
};

export default ReadAloud;
