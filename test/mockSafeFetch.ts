import { EventEmitter } from 'node:events';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { vi } from 'vitest';

export type MockHttpRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  /** Set by a handler to learn that the client dropped the request. */
  onAbort?: () => void;
};

export function mockSafeFetchTransport(
  handler: (req: MockHttpRequest, callIndex: number) => Response | Promise<Response>,
  opts?: { dnsAddress?: string; dnsFamily?: number },
): MockHttpRequest[] {
  const calls: MockHttpRequest[] = [];
  vi.spyOn(dns, 'lookup').mockImplementation((async (hostname: string) => {
    const bare =
      hostname.startsWith('[') && hostname.endsWith(']')
        ? hostname.slice(1, -1)
        : hostname;
    const family = net.isIP(bare);
    if (family !== 0) {
      return [{ address: bare, family }];
    }
    return [
      {
        address: opts?.dnsAddress ?? '93.184.216.34',
        family: opts?.dnsFamily ?? 4,
      },
    ];
  }) as never);

  // `http.request` is called two ways:
  // - `request(options, callback?)` (our safeFetch path)
  // - `request(url, options, callback?)` (playwright-core's APIRequestContext)
  // Normalize both into a merged options object before mocking the transport.
  type TransportOptions = Omit<http.RequestOptions, 'headers'> & {
    headers?: Record<string, string>;
  };
  type MockResponse = EventEmitter & {
    statusCode: number;
    rawHeaders: string[];
    headers: Record<string, string>;
    resume: () => MockResponse;
    destroy: (err?: Error) => MockResponse;
  };
  type MockRequest = EventEmitter & {
    write: (chunk: unknown) => boolean;
    setTimeout: () => MockRequest;
    destroy: (err?: Error) => MockRequest;
    end: () => MockRequest;
  };
  type ResponseCallback = (res: MockResponse) => void;
  const impl = (
    first: string | URL | TransportOptions,
    second?: TransportOptions | ResponseCallback,
    third?: ResponseCallback,
  ): MockRequest => {
    const firstIsUrl = typeof first === 'string' || first instanceof URL;
    const target = firstIsUrl ? new URL(String(first)) : undefined;
    const options: TransportOptions = firstIsUrl
      ? {
          protocol: target?.protocol ?? 'http:',
          hostname: target?.hostname ?? '',
          port: target?.port ?? '',
          path: `${target?.pathname ?? '/'}${target?.search ?? ''}`,
          ...(typeof second === 'object' && second !== null ? second : {}),
        }
      : (first ?? {});
    const callback: ((res: MockResponse) => void) | undefined =
      [second, third].find((arg) => typeof arg === 'function') as
        | ((res: MockResponse) => void)
        | undefined;

    const req = new EventEmitter() as MockRequest;
    const chunks: Buffer[] = [];
    req.write = (chunk: unknown) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    req.setTimeout = () => req;
    let sent: MockHttpRequest | undefined;
    req.destroy = (err?: Error) => {
      sent?.onAbort?.();
      if (err) queueMicrotask(() => req.emit('error', err));
      return req;
    };
    req.end = () => {
      const protocol = options.protocol || 'http:';
      const port = options.port ? `:${options.port}` : '';
      const url = `${protocol}//${options.hostname}${port}${options.path || '/'}`;
      const record: MockHttpRequest = {
        url,
        method: options.method || 'GET',
        headers: { ...(options.headers || {}) },
        body: Buffer.concat(chunks).toString('utf8'),
      };
      const callIndex = calls.length;
      calls.push(record);
      sent = record;

      Promise.resolve(handler(record, callIndex)).then(
        async (webRes) => {
          const res = new EventEmitter() as MockResponse;
          res.statusCode = webRes.status;
          const rawHeaders: string[] = [];
          const headersObj: Record<string, string> = {};
          webRes.headers.forEach((v, k) => {
            rawHeaders.push(k, v);
            headersObj[k.toLowerCase()] = v;
          });
          let destroyed = false;
          res.rawHeaders = rawHeaders;
          res.headers = headersObj;
          res.resume = () => res;
          res.destroy = (err?: Error) => {
            destroyed = true;
            if (err) queueMicrotask(() => res.emit('error', err));
            return res;
          };
          callback?.(res);
          const buf = Buffer.from(await webRes.arrayBuffer());
          queueMicrotask(() => {
            if (destroyed) return;
            if (buf.length > 0) res.emit('data', buf);
            if (!destroyed) res.emit('end');
          });
        },
        (err) => {
          queueMicrotask(() => req.emit('error', err));
        },
      );
      return req;
    };
    return req;
  };

  vi.spyOn(http, 'request').mockImplementation(impl as unknown as typeof http.request);
  vi.spyOn(https, 'request').mockImplementation(impl as unknown as typeof http.request);
  return calls;
}
