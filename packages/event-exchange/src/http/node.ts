import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { RequestHandler } from './server.js';

/**
 * Adapts the request handler to Node's `http` and to Express, which hand in
 * `IncomingMessage` and `ServerResponse` rather than a `Request`. Express strips the
 * mount path from `url` and keeps it in `originalUrl`, so the handler sees the whole path.
 */
export function toNodeListener(
  handler: RequestHandler,
): (request: IncomingMessage & { originalUrl?: string }, response: ServerResponse) => void {
  return function eventExchangeNodeListener(request, response) {
    const host = request.headers.host ?? 'localhost';
    const url = new URL(request.originalUrl ?? request.url ?? '/', `http://${host}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else if (value !== undefined) headers.set(name, value);
    }
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const webRequest = new Request(url, {
      method: request.method ?? 'GET',
      headers,
      ...(hasBody ? { body: Readable.toWeb(request) as ReadableStream, duplex: 'half' } : {}),
    } as RequestInit);
    handler(webRequest)
      .then(async (webResponse) => {
        response.statusCode = webResponse.status;
        webResponse.headers.forEach((value, name) => response.setHeader(name, value));
        response.end(Buffer.from(await webResponse.arrayBuffer()));
      })
      .catch((error: unknown) => {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: { code: 'internal-error', message: String(error) } }));
      });
  };
}
