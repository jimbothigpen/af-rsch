import { EventEmitter } from 'node:events';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export type MockHttpRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  /** Set by a handler to learn that the client dropped the request. */
  onAbort?: () => void;
};

export function mockSafeFetchTransport(
  t: {
    mock: {
      method: (target: any, name: string, impl: (...args: any[]) => any) => any;
    };
  },
  handler: (req: MockHttpRequest, callIndex: number) => Response | Promise<Response>,
  opts?: { dnsAddress?: string; dnsFamily?: number },
): MockHttpRequest[] {
  const calls: MockHttpRequest[] = [];
  t.mock.method(dns, 'lookup', async (hostname: string) => {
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
  });

  // `http.request` is called two ways:
  // - `request(options, callback?)` (our safeFetch path)
  // - `request(url, options, callback?)` (playwright-core's APIRequestContext)
  // Normalize both into a merged options object before mocking the transport.
  const impl = (
    first: any,
    second?: any,
    third?: any,
  ): any => {
    const firstIsUrl = typeof first === 'string' || first instanceof URL;
    const target = firstIsUrl ? new URL(String(first)) : undefined;
    const options: any = firstIsUrl
      ? {
          protocol: target?.protocol ?? 'http:',
          hostname: target?.hostname ?? '',
          port: target?.port ?? '',
          path: `${target?.pathname ?? '/'}${target?.search ?? ''}`,
          ...(typeof second === 'object' && second !== null ? second : {}),
        }
      : (first ?? {});
    const callback: ((res: any) => void) | undefined =
      [second, third].find((arg) => typeof arg === 'function') as
        | ((res: any) => void)
        | undefined;

    const req = new EventEmitter() as any;
    const chunks: Buffer[] = [];
    req.write = (chunk: any) => {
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
          const res = new EventEmitter() as any;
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

  t.mock.method(http, 'request', impl);
  t.mock.method(https, 'request', impl);
  return calls;
}
