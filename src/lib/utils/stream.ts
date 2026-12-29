import {
  createSseResponse,
  type CreateSseResponseOptions,
  type SseEvent,
} from '@agent-fabric/core/agent';
import type SessionManager from '@/lib/session';

export interface SseStreamWriter {
  send: (event: SseEvent | string) => void;
  close: () => void;
  readonly closed: boolean;
}

export interface NdjsonStreamWriter {
  send: (payload: Record<string, unknown>) => void;
  close: () => void;
  error: (err: unknown) => void;
  readonly closed: boolean;
}

export interface CreateNdjsonResponseOptions {
  /** Keepalive interval in milliseconds; `0` or omitted disables keepalives. */
  keepaliveMs?: number;
  /** Factory for keepalive frames; defaults to `{ type: 'keepalive', ts: Date.now() }`. */
  keepalivePayload?: () => Record<string, unknown>;
  /** Optional abort signal that closes the stream and runs cleanup. */
  signal?: AbortSignal;
  /** Additional or overriding response headers. */
  headers?: HeadersInit;
}

const DEFAULT_NDJSON_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'application/x-ndjson',
  Connection: 'keep-alive',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
};

const EMPTY_SSE_SOURCE: AsyncIterable<SseEvent | string> = {
  [Symbol.asyncIterator]() {
    return {
      next: async () => ({ value: undefined, done: true as const }),
      return: async () => ({ value: undefined, done: true as const }),
    };
  },
};

/**
 * Push-based wrapper around `@agent-fabric/core/agent`'s `createSseResponse`.
 *
 * Eliminates per-route `ReadableStream` + `reader` + `[Symbol.asyncIterator]`
 * boilerplate while preserving core SSE framing, heartbeats, abort handling,
 * and safe error framing.
 */
export function createSseStreamResponse(
  setup: (stream: SseStreamWriter) => (() => void) | void,
  options?: CreateSseResponseOptions,
): Response {
  if (options?.signal?.aborted) {
    return createSseResponse(EMPTY_SSE_SOURCE, options);
  }

  const queue: Array<SseEvent | string> = [];
  let waiting: ((result: IteratorResult<SseEvent | string>) => void) | null =
    null;
  let closed = false;
  let cleanupFn: (() => void) | undefined;

  const runCleanup = () => {
    const fn = cleanupFn;
    cleanupFn = undefined;
    fn?.();
  };

  const send = (event: SseEvent | string) => {
    if (closed) return;
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve({ value: event, done: false });
    } else {
      queue.push(event);
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    runCleanup();
    if (waiting && queue.length === 0) {
      const resolve = waiting;
      waiting = null;
      resolve({ value: undefined, done: true });
    }
  };

  const writer: SseStreamWriter = {
    send,
    close,
    get closed() {
      return closed;
    },
  };

  const teardown = setup(writer);
  if (closed) {
    teardown?.();
  } else if (teardown) {
    cleanupFn = teardown;
  }

  const source: AsyncIterable<SseEvent | string> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift()!, done: false });
          }
          if (closed) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise<IteratorResult<SseEvent | string>>((resolve) => {
            waiting = resolve;
          });
        },
        async return() {
          close();
          queue.length = 0;
          return { value: undefined, done: true };
        },
      };
    },
  };

  return createSseResponse(source, options);
}

/**
 * Creates a streaming NDJSON `Response` with shared encoding, keepalive
 * heartbeats, abort/cancel cleanup, and pre-abort short-circuiting.
 */
export function createNdjsonResponse(
  setup: (stream: NdjsonStreamWriter) => (() => void) | void,
  options?: CreateNdjsonResponseOptions,
): Response {
  const encoder = new TextEncoder();
  const headers = new Headers(DEFAULT_NDJSON_HEADERS);
  if (options?.headers) {
    new Headers(options.headers).forEach((value, key) => {
      headers.set(key, value);
    });
  }

  const signal = options?.signal;
  const keepaliveMs = options?.keepaliveMs ?? 0;
  const keepalivePayload =
    options?.keepalivePayload ?? (() => ({ type: 'keepalive', ts: Date.now() }));

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let cleanupFn: (() => void) | undefined;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let onAbort: (() => void) | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = undefined;
    }
    const fn = cleanupFn;
    cleanupFn = undefined;
    fn?.();
  };

  const send = (payload: Record<string, unknown>) => {
    if (closed) return;
    const chunk = encoder.encode(JSON.stringify(payload) + '\n');
    try {
      controller.enqueue(chunk);
    } catch {
      cleanup();
    }
  };

  const close = () => {
    if (closed) return;
    cleanup();
    try {
      controller.close();
    } catch {}
  };

  const error = (err: unknown) => {
    if (closed) return;
    cleanup();
    try {
      controller.error(err);
    } catch {}
  };

  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      if (signal?.aborted) {
        closed = true;
        try {
          controller.close();
        } catch {}
        return;
      }

      if (signal) {
        onAbort = close;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (Number.isFinite(keepaliveMs) && keepaliveMs > 0) {
        keepaliveTimer = setInterval(() => {
          send(keepalivePayload());
        }, keepaliveMs);
        keepaliveTimer.unref?.();
      }

      const teardown = setup({
        send,
        close,
        error,
        get closed() {
          return closed;
        },
      });
      if (closed) {
        teardown?.();
      } else if (teardown) {
        cleanupFn = teardown;
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(body, { headers });
}

/**
 * Bridges `SessionManager` chat turn events (`block`, `updateBlock`,
 * `researchComplete`, `end`, `error`) onto a shared NDJSON stream writer.
 */
export function subscribeSessionNdjson(
  session: SessionManager,
  stream: NdjsonStreamWriter,
): () => void {
  const unsubscribe = session.subscribe(
    (
      event: string,
      data: {
        type?: string;
        block?: unknown;
        blockId?: unknown;
        patch?: unknown;
        data?: unknown;
      },
    ) => {
    if (stream.closed) return;
    if (event === 'data') {
      if (data.type === 'block') {
        stream.send({ type: 'block', block: data.block });
      } else if (data.type === 'updateBlock') {
        stream.send({
          type: 'updateBlock',
          blockId: data.blockId,
          patch: data.patch,
        });
      } else if (data.type === 'researchComplete') {
        stream.send({ type: 'researchComplete' });
      }
    } else if (event === 'end') {
      stream.send({ type: 'messageEnd' });
      stream.close();
      session.removeAllListeners();
    } else if (event === 'error') {
      stream.send({ type: 'error', data: data.data });
      stream.close();
      session.removeAllListeners();
    }
  });

  return unsubscribe;
}
