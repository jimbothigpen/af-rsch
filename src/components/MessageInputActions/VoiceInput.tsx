'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, Mic, Square } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

function encodeWavMono16k(samples: Float32Array, sampleRate: number): Blob {
  const targetRate = 16000;
  let mono: Float32Array;
  if (sampleRate === targetRate) {
    mono = samples;
  } else {
    const ratio = sampleRate / targetRate;
    const outLen = Math.max(1, Math.round(samples.length / ratio));
    mono = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const idx = Math.min(samples.length - 1, Math.floor(i * ratio));
      mono[i] = samples[idx];
    }
  }

  const dataBytes = mono.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < mono.length; i++) {
    const clamped = Math.max(-1, Math.min(1, mono[i]));
    view.setInt16(
      offset,
      clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
      true,
    );
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

async function convertBlobToWav(
  blob: Blob,
): Promise<{ file: Blob; filename: string }> {
  try {
    const AudioCtx =
      window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) {
      return { file: blob, filename: 'recording.webm' };
    }
    const ctx = new AudioCtx();
    try {
      const arrayBuffer = await blob.arrayBuffer();
      const decoded = await ctx.decodeAudioData(arrayBuffer);
      const length = decoded.length;
      const mono = new Float32Array(length);
      const channels = decoded.numberOfChannels;
      for (let ch = 0; ch < channels; ch++) {
        const data = decoded.getChannelData(ch);
        for (let i = 0; i < length; i++) {
          mono[i] += data[i] / channels;
        }
      }
      return {
        file: encodeWavMono16k(mono, decoded.sampleRate),
        filename: 'recording.wav',
      };
    } finally {
      await ctx.close().catch(() => {});
    }
  } catch {
    return { file: blob, filename: 'recording.webm' };
  }
}

const VoiceInput = ({
  onTranscript,
  disabled = false,
}: {
  onTranscript: (text: string) => void;
  disabled?: boolean;
}) => {
  const [state, setState] = useState<'idle' | 'recording' | 'transcribing'>(
    'idle',
  );
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);

  const releaseTracks = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    recorderRef.current = null;
  };

  useEffect(() => {
    return () => {
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          // Ignore stop errors during unmount
        }
      }
      releaseTracks();
    };
  }, []);

  const stopRecording = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    } else {
      releaseTracks();
      setState('idle');
    }
  };

  const startRecording = async () => {
    if (disabled) return;
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      toast.error('Microphone recording is not supported in this browser');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];

      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        const rawChunks = chunksRef.current;
        chunksRef.current = [];
        const rawType = recorder.mimeType || 'audio/webm';
        releaseTracks();

        if (rawChunks.length === 0) {
          setState('idle');
          return;
        }

        setState('transcribing');
        try {
          const rawBlob = new Blob(rawChunks, { type: rawType });
          const { file, filename } = await convertBlobToWav(rawBlob);
          const form = new FormData();
          form.append('file', file, filename);

          const res = await fetch('/api/stt', {
            method: 'POST',
            body: form,
          });

          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 || data?.error === 'stt_unavailable') {
              toast.error('Speech-to-text is not configured or unavailable');
            } else {
              toast.error('Voice transcription failed');
            }
            return;
          }

          const data = await res.json();
          const transcript = typeof data?.text === 'string' ? data.text.trim() : '';
          if (transcript) {
            onTranscript(transcript);
          } else {
            toast.error('No speech detected');
          }
        } catch {
          toast.error('Failed to transcribe recording');
        } finally {
          setState('idle');
        }
      };

      recorder.start();
      setState('recording');
    } catch (err: any) {
      releaseTracks();
      setState('idle');
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        toast.error('Microphone permission denied');
      } else {
        toast.error('Could not access microphone');
      }
    }
  };

  return (
    <button
      type="button"
      disabled={disabled || state === 'transcribing'}
      onClick={() => {
        if (state === 'recording') {
          stopRecording();
        } else if (state === 'idle') {
          startRecording();
        }
      }}
      title={
        state === 'recording'
          ? 'Stop recording & transcribe'
          : state === 'transcribing'
            ? 'Transcribing audio...'
            : 'Voice input (STT)'
      }
      aria-label={
        state === 'recording' ? 'Stop voice recording' : 'Start voice input'
      }
      className={cn(
        'flex items-center justify-center p-1.5 rounded-lg transition duration-200 active:scale-95 disabled:opacity-50',
        state === 'recording'
          ? 'bg-af-status-error/15 text-af-status-error dark:text-af-status-error border border-af-status-error/40 animate-pulse'
          : 'text-af-dark-primary/50 dark:text-af-light-primary/50 hover:bg-light-200 hover:dark:bg-dark-200 hover:text-af-dark-primary dark:hover:text-af-light-primary',
      )}
    >
      {state === 'transcribing' ? (
        <Loader2 size={16} className="animate-spin" />
      ) : state === 'recording' ? (
        <Square size={14} className="fill-current" />
      ) : (
        <Mic size={16} />
      )}
    </button>
  );
};

export default VoiceInput;
