import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { toNodeListener } from './node.js';
import { PUBLISHER, createWorld } from '../__tests__/world.js';
import type { RequestHandler } from './server.js';

/*
 * The listener behind a real `http.createServer`, as the README serves it. Each request
 * is written by hand on a socket, because the malformed ones are precisely what an HTTP
 * client refuses to send. After each one the same server must still answer.
 */

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
});

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

async function serve(listener: ReturnType<typeof toNodeListener>): Promise<number> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

interface RawAnswer {
  readonly status: number;
  readonly body: string;
}

/** Writes `raw` as it is and reads the answer until the server closes the connection. */
function sendRaw(port: number, raw: string): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(raw, 'latin1'));
    let received = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer within 2 s to ${JSON.stringify(raw.split('\r\n')[0])}`));
    }, 2000);
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => (received += chunk));
    socket.on('error', function failed(error) {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('close', function answered() {
      clearTimeout(timer);
      const [head = '', body = ''] = received.split('\r\n\r\n');
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? Number.NaN);
      resolve({ status, body: decodeChunked(head, body) });
    });
  });
}

function decodeChunked(head: string, body: string): string {
  if (!/transfer-encoding: chunked/i.test(head)) return body;
  let decoded = '';
  let rest = body;
  for (;;) {
    const lineEnd = rest.indexOf('\r\n');
    const size = parseInt(rest.slice(0, lineEnd), 16);
    if (!(size > 0)) return decoded;
    decoded += rest.slice(lineEnd + 2, lineEnd + 2 + size);
    rest = rest.slice(lineEnd + 2 + size + 2);
  }
}

function request(line: string, headers: readonly string[] = ['Host: school.test']): string {
  return [line, ...headers, 'Connection: close', '', ''].join('\r\n');
}

/** A request the server can read, to show it is still serving after a malformed one. */
const UNKNOWN_ROUTE = request('GET /event-exchange/nowhere HTTP/1.1');

function subscriberListener() {
  return createWorld().subscriber.nodeListener;
}

describe('a request the listener cannot read as one', () => {
  it.each([
    [
      'a Host that is not a host',
      request('GET /event-exchange/v1/deliveries HTTP/1.1', ['Host: a b']),
      'the Host header is not a valid host',
    ],
    [
      'a Host with a port out of range',
      request('GET /event-exchange/v1/deliveries HTTP/1.1', ['Host: school.test:99999']),
      'the Host header is not a valid host',
    ],
    [
      'a target that is not a URL',
      request('GET //[ HTTP/1.1'),
      'the request target is not a valid URL',
    ],
    [
      'an absolute target that is not a URL',
      request('GET http://[/ HTTP/1.1'),
      'the request target is not a valid URL',
    ],
  ])('refuses %s with 400, and the server keeps serving', async (_situation, raw, reason) => {
    const port = await serve(subscriberListener());

    const refused = await sendRaw(port, raw);
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.body)).toEqual({
      error: { code: 'malformed-request', message: reason },
    });

    const next = await sendRaw(port, UNKNOWN_ROUTE);
    expect(next.status).toBe(404);
    expect(JSON.parse(next.body)).toMatchObject({ error: { code: 'unknown-route' } });
  });

  it.each(['TRACE'])(
    'refuses the method %s, which a Request cannot carry, with 405, and keeps serving',
    async (method) => {
      const port = await serve(subscriberListener());

      const refused = await sendRaw(
        port,
        request(`${method} /event-exchange/v1/deliveries HTTP/1.1`),
      );
      expect(refused.status).toBe(405);
      expect(JSON.parse(refused.body)).toEqual({
        error: { code: 'method-not-allowed', message: `${method} is not allowed here` },
      });

      expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(404);
    },
  );

  it('answers a request without Host, as HTTP/1.0 sends it', async () => {
    const port = await serve(subscriberListener());
    const answer = await sendRaw(port, 'GET /event-exchange/nowhere HTTP/1.0\r\n\r\n');
    expect(answer.status).toBe(404);
  });
});

describe('behind Express, which keeps the whole path in originalUrl', () => {
  it('refuses an originalUrl that is not a URL with 400, and keeps serving', async () => {
    const listener = subscriberListener();
    const port = await serve(function expressLike(request, response) {
      const mounted = Object.assign(request, {
        originalUrl: request.url === '/broken' ? '//[' : request.url,
      });
      listener(mounted, response);
    });

    const refused = await sendRaw(port, request('GET /broken HTTP/1.1'));
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.body)).toEqual({
      error: { code: 'malformed-request', message: 'the request target is not a valid URL' },
    });
    expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(404);
  });
});

describe('a caller that goes away mid-request', () => {
  it('keeps serving when the caller closes the connection halfway through the body', async () => {
    const port = await serve(subscriberListener());
    const partial = [
      'POST /event-exchange/v1/deliveries HTTP/1.1',
      'Host: school.test',
      `Authorization: Bearer test-application ${PUBLISHER}`,
      'Content-Type: application/json',
      'Content-Length: 1000',
      '',
      '{"subscription":',
    ].join('\r\n');
    await new Promise<void>((resolve) => {
      const socket = connect(port, '127.0.0.1', () =>
        socket.write(partial, () => setTimeout(() => socket.destroy(), 50)),
      );
      socket.on('close', () => resolve());
    });

    expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(404);
  });
});

describe('a handler that fails instead of answering', () => {
  const throwing: RequestHandler = () => {
    throw new Error('the handler threw before answering');
  };
  const rejecting: RequestHandler = () => Promise.reject(new Error('the handler rejected'));
  const rejectingWithNoText: RequestHandler = () => Promise.reject(Object.create(null));
  const brokenBody: RequestHandler = () =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('the body could not be read'));
          },
        }),
      ),
    );

  it.each([
    ['throws', throwing],
    ['rejects', rejecting],
    ['rejects with something that cannot be turned into text', rejectingWithNoText],
    ['answers with a body that cannot be read', brokenBody],
  ])('answers 500 when it %s, and keeps serving', async (_situation, handler) => {
    const port = await serve(toNodeListener(handler));
    const answer = await sendRaw(port, UNKNOWN_ROUTE);
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.body)).toMatchObject({ error: { code: 'internal-error' } });
    expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(500);
  });
});
