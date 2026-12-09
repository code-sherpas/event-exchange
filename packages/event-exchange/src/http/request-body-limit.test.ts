import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createEventExchange } from '../exchange.js';
import { toEnvelope, type EventEnvelope } from '../events.js';
import { PERMANENT_WAITS_MS } from '../subscriptions.js';
import {
  MemoryLeaseStore,
  MemorySubscriberStore,
  RecordingReporter,
  testCallerIdentifier,
  testCredentials,
} from '../testing/index.js';
import {
  PUBLISHER,
  SUBSCRIBER,
  SUBSCRIBER_URL,
  createWorld,
  type World,
} from '../__tests__/world.js';
import { createHttpSubscriberClient } from './client.js';
import { createNodeListener, toNodeListener } from './node.js';
import {
  DEFAULT_MAX_REQUEST_BODY_BYTES,
  createBoundedRequestHandler,
  type RequestHandler,
} from './server.js';

/*
 * The largest body a route reads (David, 2026-12-09): over it, 413 with its reason, and the
 * reading stops there. The cells are in docs/state-model.md, «A call to a route».
 */

const LIMIT = 10_000;
const AS_PUBLISHER = `Bearer test-application ${PUBLISHER}`;
const AS_SUBSCRIBER = `Bearer test-application ${SUBSCRIBER}`;

const TOO_LARGE = {
  error: {
    code: 'body-too-large',
    message: `the body is larger than the ${LIMIT} bytes this application accepts (maxRequestBodyBytes)`,
  },
};

/** The subscriber of `world`, answering with the limit under test. */
function subscriberWithLimit(world: World, maxRequestBodyBytes = LIMIT): RequestHandler {
  const subscriber = world.subscriber.subscriber;
  if (subscriber === undefined) throw new Error('no subscriber');
  return createBoundedRequestHandler(
    {
      basePath: '/event-exchange',
      callerIdentifier: testCallerIdentifier([PUBLISHER, SUBSCRIBER]),
      subscriber,
    },
    maxRequestBodyBytes,
  );
}

function publisherWithLimit(world: World): RequestHandler {
  const publisher = world.publisher.publisher;
  if (publisher === undefined) throw new Error('no publisher');
  return createBoundedRequestHandler(
    {
      basePath: '/event-exchange',
      callerIdentifier: testCallerIdentifier([PUBLISHER, SUBSCRIBER]),
      publisher,
    },
    LIMIT,
  );
}

/** A body that never ends, in chunks of `chunkBytes`, that says how much of it was pulled and whether it was let go. */
function endlessBody(chunkBytes: number) {
  const observed = { pulledBytes: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        observed.pulledBytes += chunkBytes;
        controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
      },
      cancel() {
        observed.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, observed };
}

/**
 * A body of `totalBytes` spaces, made chunk by chunk as it is read — never held whole — for
 * requests that cross a real connection. Endless bodies are only for handlers called directly.
 */
function streamedBody(totalBytes: number, chunkBytes = 64 * 1024): ReadableStream<Uint8Array> {
  let left = totalBytes;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (left <= 0) return controller.close();
        const size = Math.min(chunkBytes, left);
        left -= size;
        controller.enqueue(new Uint8Array(size).fill(0x20));
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Fails the test when the process grew by more than `megabytes` while `run` ran: a body that is
 * dropped as it arrives holds nothing, so growth means something kept what it read.
 */
async function withinMemory<T>(megabytes: number, run: () => Promise<T>): Promise<T> {
  const before = process.memoryUsage().rss;
  const result = await run();
  const grownMegabytes = (process.memoryUsage().rss - before) / (1024 * 1024);
  expect(grownMegabytes).toBeLessThan(megabytes);
  return result;
}

function deliveryRequest(
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${SUBSCRIBER_URL}/v1/deliveries`, {
    method: 'POST',
    headers: { authorization: AS_PUBLISHER, 'content-type': 'application/json', ...headers },
    body,
    duplex: 'half',
  } as RequestInit);
}

/** The next delivery the publisher would send, as the bytes it would send, padded with spaces to `bytes`. */
async function nextDeliveryOf(world: World, bytes: number): Promise<string> {
  await world.settle();
  await world.savePeople({ id: 'ana', name: 'Ana' });
  const last = world.publisherStore.log[world.publisherStore.log.length - 1];
  if (last === undefined) throw new Error('nothing recorded');
  const body = JSON.stringify({
    subscription: world.subscriptionId(),
    events: [toEnvelope(last)],
  });
  if (Buffer.byteLength(body) > bytes) throw new Error('the delivery is already larger');
  return body.padEnd(bytes, ' ');
}

describe('a body over the limit', () => {
  it('is refused with 413 and its reason, without reading any of it, when Content-Length already passes it', async () => {
    const world = createWorld();
    const { stream, observed } = endlessBody(1000);

    const answer = await subscriberWithLimit(world)(
      deliveryRequest(stream, { 'content-length': String(LIMIT + 1) }),
    );

    expect(answer.status).toBe(413);
    expect(await answer.json()).toEqual(TOO_LARGE);
    expect(observed.pulledBytes).toBe(0);
  });

  it('is refused with 413 as soon as a body without Content-Length passes it, and the rest is never read', async () => {
    const world = createWorld();
    const { stream, observed } = endlessBody(1000);

    const answer = await subscriberWithLimit(world)(deliveryRequest(stream));

    expect(answer.status).toBe(413);
    expect(await answer.json()).toEqual(TOO_LARGE);
    // It stops at the chunk that passes the limit, and lets the stream go.
    expect(observed.pulledBytes).toBe(LIMIT + 1000);
    expect(observed.cancelled).toBe(true);
  });

  it('is refused on the publisher too: subscribing with a body over the limit creates nothing', async () => {
    const world = createWorld();
    const answer = await publisherWithLimit(world)(
      new Request('https://people.test/event-exchange/v1/subscriptions', {
        method: 'POST',
        headers: { authorization: AS_SUBSCRIBER, 'content-type': 'application/json' },
        body: JSON.stringify({
          types: ['person.changed.v1'],
          deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries`,
        }).padEnd(LIMIT + 1, ' '),
      }),
    );

    expect(answer.status).toBe(413);
    expect(await answer.json()).toEqual(TOO_LARGE);
    expect(world.publisherStore.subscriptions.size).toBe(0);
  });

  it('is not looked at before the caller is identified: someone unidentified gets 401', async () => {
    const world = createWorld();
    const { stream } = endlessBody(1000);

    const answer = await subscriberWithLimit(world)(
      deliveryRequest(stream, { authorization: 'Bearer nobody', 'content-length': '1000000000' }),
    );

    expect(answer.status).toBe(401);
  });
});

describe('a body whose Content-Length does not tell the truth', () => {
  it.each([
    ['lower than what is sent', '10'],
    ['not a number', 'lots'],
  ])('is counted as it arrives when Content-Length is %s', async (_situation, contentLength) => {
    const world = createWorld();
    const { stream, observed } = endlessBody(1000);

    const answer = await subscriberWithLimit(world)(
      deliveryRequest(stream, { 'content-length': contentLength }),
    );

    expect(answer.status).toBe(413);
    expect(observed.pulledBytes).toBe(LIMIT + 1000);
  });
});

describe('a body in many tiny chunks', () => {
  function inChunksOf(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
    let offset = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.byteLength) return controller.close();
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
      },
    });
  }

  it.each([
    ['at the limit, is read whole', 0, 200],
    ['one byte over it, is refused', 1, 413],
  ])('one byte each, %s', async (_situation, overBy, status) => {
    const world = createWorld();
    const bytes = new TextEncoder().encode(await nextDeliveryOf(world, 2000));

    const answer = await subscriberWithLimit(
      world,
      2000 - overBy,
    )(deliveryRequest(inChunksOf(bytes, 1)));

    expect(answer.status).toBe(status);
  });
});

describe('a body that cannot be read to its end', () => {
  it('is refused with 400 and its reason when the stream fails midway — the caller went away', async () => {
    const world = createWorld();
    let sent = false;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error('the connection was reset'));
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"subscription":'));
      },
    });

    const answer = await subscriberWithLimit(world)(deliveryRequest(failing));

    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({
      error: { code: 'unreadable-body', message: 'the body could not be read to its end' },
    });
  });
});

describe('a body at the limit', () => {
  it.each([
    ['exactly at the limit', 0, 200],
    ['one byte over it', 1, 413],
  ])('is read whole %s', async (_situation, overBy, status) => {
    const world = createWorld();
    const body = await nextDeliveryOf(world, 2000);

    const answer = await subscriberWithLimit(world, 2000 - overBy)(deliveryRequest(body));

    expect(answer.status).toBe(status);
    if (status === 200) expect(await answer.json()).toEqual({ acceptedUpTo: 1 });
  });

  it('is read whole when it arrives in chunks without Content-Length', async () => {
    const world = createWorld();
    const bytes = new TextEncoder().encode(await nextDeliveryOf(world, 2000));
    const inChunks = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.byteLength; offset += 300)
          controller.enqueue(bytes.slice(offset, offset + 300));
        controller.close();
      },
    });

    const answer = await subscriberWithLimit(world, 2000)(deliveryRequest(inChunks));

    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ acceptedUpTo: 1 });
  });
});

describe('behind a real Node server', () => {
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

  async function serve(handler: RequestHandler): Promise<number> {
    const server = createServer(toNodeListener(handler));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  /** Sends only the head of a request and reads the answer: the body it announces never comes. */
  function sendHeadOnly(port: number, head: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => socket.write(head, 'latin1'));
      let received = '';
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('no answer within 2 s: the server waited for the body'));
      }, 2000);
      socket.setEncoding('latin1');
      socket.on('data', function collect(chunk: string) {
        received += chunk;
        if (received.includes('\r\n\r\n') && received.includes('}')) {
          clearTimeout(timer);
          socket.destroy();
          resolve(received);
        }
      });
      socket.on('error', function failed(error) {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  it('answers 413 at once to a Content-Length over what it lets arrive, without waiting for the body', async () => {
    const port = await serve(subscriberWithLimit(createWorld()));

    const answer = await sendHeadOnly(
      port,
      [
        'POST /event-exchange/v1/deliveries HTTP/1.1',
        'Host: school.test',
        `Authorization: ${AS_PUBLISHER}`,
        'Content-Type: application/json',
        'Content-Length: 1000000000',
        '',
        '',
      ].join('\r\n'),
    );

    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(answer).toContain('"code":"body-too-large"');
  });

  it('answers 413 to a chunked body that passes the limit, and the caller receives it', async () => {
    const port = await serve(subscriberWithLimit(createWorld()));
    // Bounded: a client whose connection breaks keeps reading the body it was sending, so an
    // endless one here grows the test process without end (ALEXANDRIA-921).
    const stream = streamedBody(100 * LIMIT);

    const answer = await fetch(`http://127.0.0.1:${port}/event-exchange/v1/deliveries`, {
      method: 'POST',
      headers: { authorization: AS_PUBLISHER, 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
      signal: AbortSignal.timeout(5000),
    } as RequestInit);

    expect(answer.status).toBe(413);
    expect(await answer.json()).toEqual(TOO_LARGE);
  });

  /** `fetch`, sending the body as a stream: it goes chunked, without `Content-Length`. */
  function fetchWithoutContentLength(url: string | URL | Request, init?: RequestInit) {
    const body = init?.body;
    if (typeof body !== 'string') return fetch(url, init);
    return fetch(url, { ...init, body: new Blob([body]).stream(), duplex: 'half' } as RequestInit);
  }

  /** Delivers `events` `times` times in a row with the client a publisher uses, and tallies the outcomes. */
  async function deliverInARow(
    port: number,
    sending: 'with Content-Length' | 'without Content-Length',
    bodyBytes: number,
    times: number,
  ): Promise<Record<string, number>> {
    const client = createHttpSubscriberClient({
      credentials: testCredentials(PUBLISHER),
      ...(sending === 'with Content-Length' ? {} : { fetch: fetchWithoutContentLength }),
    });
    const target = {
      subscriber: SUBSCRIBER,
      deliveryUrl: `http://127.0.0.1:${port}/event-exchange/v1/deliveries`,
    };
    const tally: Record<string, number> = {};
    for (let attempt = 0; attempt < times; attempt++) {
      const outcome = await client.deliver(target, {
        subscriptionId: 'some-subscription',
        events: [eventOf(bodyBytes)],
      });
      const seen = outcome.match(
        () => 'accepted',
        (failure) =>
          failure.kind === 'refused' ? `refused ${failure.status} ${failure.code}` : failure.kind,
      );
      tally[seen] = (tally[seen] ?? 0) + 1;
    }
    return tally;
  }

  /** An event whose data alone takes `bytes`. */
  function eventOf(bytes: number): EventEnvelope {
    return {
      specversion: '1.0',
      id: '6f1c1f4e-2c8e-4a59-9f43-6a0d0f0b5a11',
      source: PUBLISHER,
      type: 'person.changed.v1',
      subject: 'ana',
      time: '2026-12-09T00:00:00.000Z',
      datacontenttype: 'application/json',
      data: { name: 'a'.repeat(bytes) },
      position: 1,
      subjectversion: 1,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    };
  }

  function openConnections(server: Server): Promise<number> {
    return new Promise((resolve, reject) =>
      server.getConnections((error, count) => (error ? reject(error) : resolve(count))),
    );
  }

  /** Until the server has closed every connection, or `ms` have passed. */
  async function connectionsAfterClosing(server: Server, ms: number): Promise<number> {
    const deadline = Date.now() + ms;
    for (;;) {
      const count = await openConnections(server);
      if (count === 0 || Date.now() > deadline) return count;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  // A delivery larger than the subscriber accepts reaches the publisher as the 413 it is, every
  // time, never as a broken connection (ALEXANDRIA-921): otherwise the publisher counts it as
  // transient and its queue takes hours to stop instead of half an hour.
  // The limit is large enough that the body does not fit whole in the buffers between client and
  // server, as a real delivery's does not.
  const LARGE_LIMIT = 256 * 1024;
  it.each([
    ['with Content-Length', 'just over the limit', LARGE_LIMIT + 1],
    ['with Content-Length', 'far over the limit', 16 * LARGE_LIMIT],
    ['without Content-Length', 'just over the limit', LARGE_LIMIT + 1],
    ['without Content-Length', 'far over the limit', 16 * LARGE_LIMIT],
  ] as const)(
    'refuses every delivery %s %s with 413 body-too-large, closes each connection and keeps serving',
    async (sending, _size, bodyBytes) => {
      const world = createWorld();
      const server = createServer(toNodeListener(subscriberWithLimit(world, LARGE_LIMIT)));
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;

      const tally = await withinMemory(256, () => deliverInARow(port, sending, bodyBytes, 10));

      expect(tally).toEqual({ 'refused 413 body-too-large': 10 });
      expect(await connectionsAfterClosing(server, 1000)).toBe(0);
      const next = await fetch(`http://127.0.0.1:${port}/event-exchange/nowhere`);
      expect(next.status).toBe(404);
    },
    30_000,
  );

  // Past what the listener lets arrive, it does not read the rest: the answer goes at once and
  // the connection is closed behind it, so the caller may see the connection broken instead.
  const MOST_LET_ARRIVE = 1024 * 1024;
  it.each(['with Content-Length', 'without Content-Length'] as const)(
    'closes the connection without reading a body %s larger than it lets arrive, and keeps serving',
    async (sending) => {
      const world = createWorld();
      const server = createServer(
        createNodeListener(subscriberWithLimit(world, LARGE_LIMIT), new RecordingReporter(), {
          maxBodyBytes: MOST_LET_ARRIVE,
          maxMs: 15_000,
        }),
      );
      servers.push(server);
      let bytesRead = 0;
      server.on('connection', function countWhatArrives(socket) {
        socket.on('close', () => (bytesRead += socket.bytesRead));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;

      const tally = await withinMemory(256, () =>
        deliverInARow(port, sending, 16 * MOST_LET_ARRIVE, 3),
      );

      // What arrives is what the listener let arrive and what was on its way, never the bodies.
      expect(await connectionsAfterClosing(server, 1000)).toBe(0);
      expect(bytesRead).toBeLessThan(3 * (MOST_LET_ARRIVE + 4 * 1024 * 1024));
      for (const seen of Object.keys(tally))
        expect(['refused 413 body-too-large', 'unreachable']).toContain(seen);
      const next = await fetch(`http://127.0.0.1:${port}/event-exchange/nowhere`);
      expect(next.status).toBe(404);
    },
    30_000,
  );

  it('waits for a body it lets arrive only so long: one that stalls is answered with 413 and its connection closed', async () => {
    const world = createWorld();
    const server = createServer(
      createNodeListener(subscriberWithLimit(world), new RecordingReporter(), {
        maxBodyBytes: 100 * LIMIT,
        maxMs: 300,
      }),
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const startedAt = Date.now();

    // Over the limit, within what it lets arrive, and the body never comes.
    const answer = await sendHeadOnly(
      port,
      [
        'POST /event-exchange/v1/deliveries HTTP/1.1',
        'Host: school.test',
        `Authorization: ${AS_PUBLISHER}`,
        'Content-Type: application/json',
        `Content-Length: ${2 * LIMIT}`,
        '',
        '',
      ].join('\r\n'),
    );

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(answer).toMatch(/\r\nConnection: close\r\n/i);
    expect(await connectionsAfterClosing(server, 1000)).toBe(0);
  });

  it('keeps the connection open after an answer that read the whole body', async () => {
    const world = createWorld();
    const server = createServer(toNodeListener(subscriberWithLimit(world)));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const seen: { status: number; connection: string | null }[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await fetch(`http://127.0.0.1:${port}/event-exchange/v1/deliveries`, {
        method: 'POST',
        headers: { authorization: AS_PUBLISHER, 'content-type': 'application/json' },
        body: '{}',
      });
      await answer.arrayBuffer();
      seen.push({ status: answer.status, connection: answer.headers.get('connection') });
    }

    expect(seen).toEqual([
      { status: 400, connection: 'keep-alive' },
      { status: 400, connection: 'keep-alive' },
    ]);
  });
});

describe('for the publisher that delivers it', () => {
  it('a 413 is permanent: the queue stops after its retries, reported with the reason, which the command line shows', async () => {
    const world = createWorld();
    await world.settle();
    world.network.register(SUBSCRIBER_URL, subscriberWithLimit(world, 1000));
    await world.savePeople({ id: 'ana', name: 'a'.repeat(2000) });

    await world.publisher.runners.publisher?.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      world.clock.advance(wait);
      await world.publisher.runners.publisher?.tick();
    }

    const reason =
      'refused with 413 body-too-large: the body is larger than the 1000 bytes this application accepts (maxRequestBodyBytes)';
    expect(world.publisherReporter.reported).toEqual([
      expect.objectContaining({ kind: 'delivery-stopped', lastError: reason }),
    ]);
    const status = await world.publisher.commandLine(['status']);
    expect(status.output).toContain('STOPPED');
    expect(status.output).toContain(`last error: ${reason}`);
    expect(world.copy.byId.has('ana')).toBe(false);
  });
});

describe('the limit, as configured', () => {
  function exchangeWith(maxRequestBodyBytes: number | undefined) {
    return createEventExchange({
      application: SUBSCRIBER,
      basePath: '/event-exchange',
      callerIdentifier: testCallerIdentifier([PUBLISHER]),
      credentials: testCredentials(SUBSCRIBER),
      reporter: new RecordingReporter(),
      leases: new MemoryLeaseStore(),
      ...(maxRequestBodyBytes === undefined ? {} : { maxRequestBodyBytes }),
      subscriber: {
        baseUrl: SUBSCRIBER_URL,
        publishers: {},
        subscriptions: [],
        store: new MemorySubscriberStore(),
      },
    });
  }

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses %s: it is a positive whole number of bytes',
    (value) => {
      expect(exchangeWith(value)._unsafeUnwrapErr()).toEqual({
        kind: 'invalid-configuration',
        problems: [`maxRequestBodyBytes must be a positive whole number of bytes, not ${value}`],
      });
    },
  );

  it('is 16 MiB when left out', async () => {
    const exchange = exchangeWith(undefined)._unsafeUnwrap();
    expect(DEFAULT_MAX_REQUEST_BODY_BYTES).toBe(16 * 1024 * 1024);

    const over = await exchange.handleRequest(
      deliveryRequest('{}', { 'content-length': String(DEFAULT_MAX_REQUEST_BODY_BYTES + 1) }),
    );
    const at = await exchange.handleRequest(
      deliveryRequest('{}', { 'content-length': String(DEFAULT_MAX_REQUEST_BODY_BYTES) }),
    );

    expect(over.status).toBe(413);
    expect(at.status).not.toBe(413);
  });
});
