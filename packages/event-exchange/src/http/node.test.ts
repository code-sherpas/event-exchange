import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toNodeListener } from './node.js';
import { PUBLISHER, createWorld } from '../__tests__/world.js';
import { createEventExchange } from '../exchange.js';
import type { CallerIdentifier, FailureReporter } from '../ports.js';
import { MemoryLeaseStore, RecordingReporter, testCredentials } from '../testing/index.js';
import type { RequestHandler } from './server.js';

/*
 * The listener behind a real `http.createServer`, as the README serves it. Each request
 * is written by hand on a socket, because the malformed ones are precisely what an HTTP
 * client refuses to send. After each one the same server must still answer.
 */

const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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

/** The body of every 500: a fixed code and reason, whatever failed. */
const INTERNAL_ERROR = {
  error: { code: 'internal-error', message: 'the request could not be answered' },
};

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
  ])('refuses %s with 400, unreported, and keeps serving', async (_situation, raw, reason) => {
    const world = createWorld();
    const port = await serve(world.subscriber.nodeListener);

    const refused = await sendRaw(port, raw);
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.body)).toEqual({
      error: { code: 'malformed-request', message: reason },
    });

    const next = await sendRaw(port, UNKNOWN_ROUTE);
    expect(next.status).toBe(404);
    expect(JSON.parse(next.body)).toMatchObject({ error: { code: 'unknown-route' } });
    expect(world.subscriberReporter.reported).toEqual([]);
  });

  it.each(['TRACE'])(
    'refuses the method %s, which a Request cannot carry, with 405, unreported, and keeps serving',
    async (method) => {
      const world = createWorld();
      const port = await serve(world.subscriber.nodeListener);

      const refused = await sendRaw(
        port,
        request(`${method} /event-exchange/v1/deliveries HTTP/1.1`),
      );
      expect(refused.status).toBe(405);
      expect(JSON.parse(refused.body)).toEqual({
        error: { code: 'method-not-allowed', message: `${method} is not allowed here` },
      });

      expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(404);
      expect(world.subscriberReporter.reported).toEqual([]);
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
  /** What it throws quotes a value, as what a database says can: an email. */
  const EMAIL = 'ana.secret@example.com';
  const thrown = new Error(`the handler threw before answering, at db.internal:5432, on ${EMAIL}`);
  const rejected = new Error('the handler rejected with secret internals');
  const noText: unknown = Object.create(null);
  const unreadable = new Error('the body could not be read');
  const throwing: RequestHandler = () => {
    throw thrown;
  };
  const rejecting: RequestHandler = () => Promise.reject(rejected);
  const rejectingWithNoText: RequestHandler = () => Promise.reject(noText);
  const brokenBody: RequestHandler = () =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(unreadable);
          },
        }),
      ),
    );

  it.each([
    ['throws', throwing, thrown, { className: 'Error' }],
    ['rejects', rejecting, rejected, { className: 'Error' }],
    [
      'rejects with something that cannot be turned into text',
      rejectingWithNoText,
      noText,
      { className: 'Object' },
    ],
    ['answers with a body that cannot be read', brokenBody, unreadable, { className: 'Error' }],
  ])(
    'answers a fixed 500 when it %s, reports it once by its class, hands what it threw apart, and keeps serving',
    async (_situation, handler, cause, error) => {
      const reporter = new RecordingReporter();
      const port = await serve(toNodeListener(handler, reporter));

      const answer = await sendRaw(port, request('GET /event-exchange/nowhere?cursor=7 HTTP/1.1'));
      expect(answer.status).toBe(500);
      expect(JSON.parse(answer.body)).toEqual(INTERNAL_ERROR);
      expect(reporter.reported).toEqual([
        {
          kind: 'request-failed',
          reason: 'handler-failed',
          method: 'GET',
          path: '/event-exchange/nowhere',
          headersSent: false,
          error,
        },
      ]);
      expect(reporter.origins).toEqual([{ error: cause }]);
      expect(reporter.origins[0]?.error).toBe(cause);

      expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(500);
      expect(reporter.kinds()).toEqual(['request-failed', 'request-failed']);
    },
  );

  it('never sends what the error says to the caller, nor reports it', async () => {
    const reporter = new RecordingReporter();
    const port = await serve(toNodeListener(throwing, reporter));
    const answer = await sendRaw(port, UNKNOWN_ROUTE);
    expect(answer.body).not.toContain('db.internal');
    expect(answer.body).not.toContain(EMAIL);
    expect(JSON.stringify(reporter.reported)).not.toContain(EMAIL);
    expect(JSON.stringify(reporter.reported)).not.toContain('db.internal');
  });

  it('closes the connection when the headers had already gone, and reports that they had', async () => {
    const reporter = new RecordingReporter();
    const listener = toNodeListener(throwing, reporter);
    const port = await serve(function headersAlreadySent(request, response) {
      response.flushHeaders();
      listener(request, response);
    });

    const cut = await sendRaw(port, UNKNOWN_ROUTE);
    // The status line that had gone stays the only one: no 500 and no body follow it.
    expect(cut.status).toBe(200);
    expect(cut.body).not.toContain('internal-error');
    expect(reporter.reported).toEqual([
      expect.objectContaining({
        kind: 'request-failed',
        headersSent: true,
        error: { className: 'Error' },
      }),
    ]);
    expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(200);
  });

  it('reports a Request that cannot be built from what Node accepted, never its headers', async () => {
    const reporter = new RecordingReporter();
    const listener = toNodeListener(() => Promise.resolve(new Response(null)), reporter);
    const port = await serve(function headerAFetchRequestRefuses(request, response) {
      request.headers['bad header name'] = 'personal@example.test';
      listener(request, response);
    });

    const answer = await sendRaw(
      port,
      request('POST /event-exchange/v1/deliveries HTTP/1.1', [
        'Host: school.test',
        'Content-Length: 0',
      ]),
    );
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.body)).toEqual(INTERNAL_ERROR);
    expect(reporter.reported).toEqual([
      {
        kind: 'request-failed',
        reason: 'request-not-built',
        method: 'POST',
        path: '/event-exchange/v1/deliveries',
        headersSent: false,
        error: { className: 'TypeError' },
      },
    ]);
    expect(JSON.stringify(reporter.reported)).not.toContain('personal@example.test');
    expect(JSON.stringify(reporter.reported)).not.toContain('bad header name');
    // What `Headers` threw quotes the header, which can carry a credential: not even the
    // application's own reporter gets it.
    expect(reporter.origins).toEqual([undefined]);
  });
});

describe('a reporter that fails', () => {
  function throwingReporter(): FailureReporter {
    return {
      report() {
        throw new Error('error tracking is down');
      },
    };
  }
  function rejectingReporter(): FailureReporter {
    return {
      report: async function reportAndReject() {
        throw new Error('error tracking rejected');
      },
    };
  }

  it.each([
    ['throws', throwingReporter()],
    ['returns a promise that rejects', rejectingReporter()],
  ])(
    'when it %s, the 500 is still answered, the failure goes to standard error, and the process keeps serving',
    async (_situation, reporter) => {
      const standardError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const handler: RequestHandler = () => Promise.reject(new Error('the handler rejected'));
      const port = await serve(toNodeListener(handler, reporter));

      const answer = await sendRaw(port, UNKNOWN_ROUTE);
      expect(answer.status).toBe(500);
      expect(JSON.parse(answer.body)).toEqual(INTERNAL_ERROR);
      await vi.waitFor(() =>
        expect(standardError).toHaveBeenCalledWith(
          'event-exchange: the failure reporter failed on',
          expect.objectContaining({ kind: 'request-failed' }),
          expect.any(Error),
        ),
      );
      expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(500);
    },
  );

  it('without a reporter, called on its own, the failure goes to standard error', async () => {
    const standardError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const port = await serve(
      toNodeListener(() => Promise.reject(new Error('the handler rejected'))),
    );

    expect((await sendRaw(port, UNKNOWN_ROUTE)).status).toBe(500);
    expect(standardError).toHaveBeenCalledOnce();
    expect(standardError).toHaveBeenCalledWith(
      'event-exchange:',
      expect.objectContaining({ kind: 'request-failed', reason: 'handler-failed' }),
    );
  });
});

describe("createEventExchange's nodeListener", () => {
  it("reports its 500s to the application's reporter, with nothing else to pass", async () => {
    const reporter = new RecordingReporter();
    const broken = new Error('the verifier threw instead of answering');
    const throwingIdentifier: CallerIdentifier = {
      identify() {
        throw broken;
      },
    };
    const exchange = createEventExchange({
      application: 'school-web-application',
      basePath: '/event-exchange',
      callerIdentifier: throwingIdentifier,
      credentials: testCredentials('school-web-application'),
      reporter,
      leases: new MemoryLeaseStore(),
    })._unsafeUnwrap();
    const port = await serve(exchange.nodeListener);

    const answer = await sendRaw(
      port,
      request('POST /event-exchange/v1/deliveries HTTP/1.1', [
        'Host: school.test',
        'Content-Length: 0',
      ]),
    );
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.body)).toEqual(INTERNAL_ERROR);
    expect(reporter.reported).toEqual([
      {
        kind: 'request-failed',
        reason: 'handler-failed',
        method: 'POST',
        path: '/event-exchange/v1/deliveries',
        headersSent: false,
        error: { className: 'Error' },
      },
    ]);
    expect(reporter.origins).toEqual([{ error: broken }]);
  });
});
