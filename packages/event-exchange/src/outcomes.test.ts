import { describe, expect, it } from 'vitest';
import { trace } from '@opentelemetry/api';
import { createEventExchange } from './exchange.js';
import { errAsync, okAsync } from 'neverthrow';
import { createPublisher } from './publisher.js';
import { createHttpSubscriberClient } from './http/client.js';
import { continueTrace, currentTraceparent } from './trace.js';
import {
  MemoryLeaseStore,
  MemoryPublisherStore,
  MemoryTransaction,
  RecordingReporter,
  testCallerIdentifier,
  testCredentials,
} from './testing/index.js';
import {
  OUTSIDER,
  PERSON_CHANGED,
  PERSON_DELETED,
  PUBLISHER,
  PUBLISHER_URL,
  SUBSCRIBER,
  SUBSCRIBER_URL,
  createWorld,
  personChanged,
  type World,
} from './__tests__/world.js';

/* The outcomes of each operation, as «Resultados de cada operación» lists them. */

function publisherOf(world: World) {
  const publisher = world.publisher.publisher;
  if (publisher === undefined) throw new Error('no publisher');
  return publisher;
}

describe('recording', () => {
  it('records every event of an operation together, in order, with its envelope', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' }, { id: 'bea', name: 'Bea' });
    expect(world.publisherStore.log.map(({ position, subject }) => [position, subject])).toEqual([
      [1, 'ana'],
      [2, 'bea'],
    ]);
    const [first] = world.publisherStore.log;
    expect(first).toMatchObject({ source: PUBLISHER, type: PERSON_CHANGED, subjectVersion: 1 });
    expect(first?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  });

  it('leaves neither the change nor the event when the operation fails after recording', async () => {
    const world = createWorld();
    const publisher = publisherOf(world);
    const outcome = await world.publisherStore.transaction((transaction) =>
      publisher
        .record(transaction, [world.people.save(transaction, { id: 'ana', name: 'Ana' })])
        .andThen(() => errAsync('a later step of the operation failed')),
    );
    expect(outcome._unsafeUnwrapErr()).toBe('a later step of the operation failed');
    expect(world.publisherStore.log).toEqual([]);
    expect(world.people.byId.size).toBe(0);
  });

  it('fails, and so fails the operation, when the database fails', async () => {
    const world = createWorld();
    world.publisherStore.outage.start();
    const transaction = new MemoryTransaction();
    const outcome = await publisherOf(world).record(transaction, [
      world.people.save(transaction, { id: 'a', name: 'A' }),
    ]);
    expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: 'store-failure' });
  });

  it('refuses an event of a type it does not publish, or that does not satisfy its schema', async () => {
    const world = createWorld();
    const publisher = publisherOf(world);
    const transaction = new MemoryTransaction();
    const unknown = await publisher.record(transaction, [
      { type: 'person.renamed.v1', subject: 'a', subjectVersion: 1, data: {} },
    ]);
    expect(unknown._unsafeUnwrapErr()).toEqual({
      kind: 'unknown-event-type',
      type: 'person.renamed.v1',
    });
    const invalid = await publisher.record(transaction, [
      { type: PERSON_CHANGED, subject: 'a', subjectVersion: 1, data: { id: 'a' } },
    ]);
    expect(invalid._unsafeUnwrapErr()).toMatchObject({ kind: 'schema-violation' });
    const unversioned = await publisher.record(transaction, [
      { type: PERSON_CHANGED, subject: 'a', subjectVersion: 0, data: { id: 'a', name: 'A' } },
    ]);
    expect(unversioned._unsafeUnwrapErr()).toMatchObject({ kind: 'invalid-event' });
  });

  it('continues the trace of the event being processed, so what it records inherits it', () => {
    const parent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    expect(trace.getActiveSpan()).toBeUndefined();
    expect(continueTrace(parent, () => currentTraceparent())).toBe(parent);
    expect(currentTraceparent()).not.toBe(parent);
  });
});

describe('subscribing, from the subscriber', () => {
  it('subscribes, takes the initial copy, activates, and is then delivered to', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    expect(world.publisherStore.subscriptions.size).toBe(1);
    expect([...world.publisherStore.subscriptions.values()][0]?.status.kind).toBe('active');
    expect(world.copy.byId.get('ana')).toEqual({ person: { id: 'ana', name: 'Ana' }, version: 1 });
    await world.savePeople({ id: 'ana', name: 'Ana María' });
    await world.settle();
    expect(world.copy.byId.get('ana')).toEqual({
      person: { id: 'ana', name: 'Ana María' },
      version: 2,
    });
  });

  it('changes nothing when it asks again for a subscription that exists', async () => {
    const world = createWorld();
    await world.settle();
    const before = [...world.publisherStore.subscriptions.values()];
    const subscriber = world.subscriber.subscriber;
    (subscriber?.subscribingStates() as Map<string, unknown>).set(PUBLISHER, {
      kind: 'pending',
      failingSince: undefined,
      nextAttemptAt: new Date(0),
      attempts: 0,
      lastError: undefined,
      refusalReported: false,
      longFailureReported: false,
    });
    await world.settle();
    expect([...world.publisherStore.subscriptions.values()]).toEqual(before);
  });

  it('reports a refusal once, and keeps retrying', async () => {
    const world = createWorld({ allowList: {} });
    await world.pass();
    world.clock.advance(60_000);
    await world.pass();
    expect(world.subscriberReporter.reported).toEqual([
      expect.objectContaining({
        kind: 'subscription-refused',
        publisher: PUBLISHER,
        reason: 'not-authorized',
      }),
    ]);
    expect(world.publisherReporter.reported).toEqual([]);
  });

  it('is refused, with the reason, a subscription to a type that does not exist', async () => {
    const world = createWorld({ subscribedTypes: [PERSON_CHANGED] });
    // The publisher's list changes nothing about types it does not publish.
    const outcome = await publisherOf(world).subscribe(SUBSCRIBER, {
      types: ['person.renamed.v1'],
      deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries`,
    });
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr().kind).toBe('unknown-type');
  });

  it('retries while the publisher does not answer, and reports once after an hour', async () => {
    const world = createWorld();
    world.network.takeDown(PUBLISHER_URL);
    for (let minutes = 0; minutes <= 130; minutes += 10) {
      await world.subscriber.runners.subscriber?.tick();
      world.clock.advance(10 * 60 * 1000);
    }
    expect(world.subscriberReporter.kinds()).toEqual(['subscribing-failing-for-an-hour']);
    world.network.bringUp(PUBLISHER_URL);
    world.clock.advance(60 * 60 * 1000);
    await world.settle();
    expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)?.kind).toBe(
      'subscribed',
    );
  });

  it('rebuilds its copy when the publisher has an active subscription it does not know', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    const firstId = world.subscriptionId();
    // The subscriber's database was reset.
    world.subscriberStore.subscriptions.clear();
    world.copy.byId.clear();
    (world.subscriber.subscriber?.subscribingStates() as Map<string, unknown>).set(PUBLISHER, {
      kind: 'pending',
      failingSince: undefined,
      nextAttemptAt: new Date(0),
      attempts: 0,
      lastError: undefined,
      refusalReported: false,
      longFailureReported: false,
    });
    await world.settle();
    expect(world.subscriptionId()).not.toBe(firstId);
    expect(world.copy.byId.has('ana')).toBe(true);
  });
});

describe('the initial copy converges on the latest state', () => {
  /*
   * Six cases: no change, a change before or after the dump reads it, created during the
   * dump, deleted before or after the dump reads it. The dump reads at the moment the
   * subscriber asks for each page; the events recorded since the registration are
   * delivered after activation. Pages of one person make the timing explicit.
   */
  async function subscribeAndDumpWith(world: World, betweenPages: () => Promise<void>) {
    const publisher = publisherOf(world);
    const subscribed = await publisher.subscribe(SUBSCRIBER, {
      types: [PERSON_CHANGED, PERSON_DELETED],
      deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries`,
    });
    const id = subscribed._unsafeUnwrap()._unsafeUnwrap().id;
    world.subscriberStore.replaceSubscription(
      {
        id,
        publisher: PUBLISHER,
        types: [PERSON_CHANGED, PERSON_DELETED],
        lastReceivedPosition: 0,
        revision: 1,
        processing: { kind: 'running', health: { kind: 'healthy' } },
      },
      0,
    );
    await betweenPages();
    // The subscriber's own pass then dumps, activates and is delivered to.
    await world.settle();
  }

  function expectCopyEqualsPublisher(world: World) {
    expect(new Map([...world.copy.byId].map(([id, { person }]) => [id, person]))).toEqual(
      new Map([...world.people.byId].map(([id, { person }]) => [id, person])),
    );
  }

  it('with no change', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await subscribeAndDumpWith(world, async () => undefined);
    expectCopyEqualsPublisher(world);
  });

  it('with a change after registering and before the dump reads it', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await subscribeAndDumpWith(world, () => world.savePeople({ id: 'ana', name: 'Ana María' }));
    expectCopyEqualsPublisher(world);
    expect(world.copy.byId.get('ana')?.version).toBe(2);
  });

  it('with a change after the dump read it', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await subscribeAndDumpWith(world, async () => undefined);
    await world.savePeople({ id: 'ana', name: 'Ana María' });
    await world.settle();
    expectCopyEqualsPublisher(world);
  });

  it('with someone created during the dump', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await subscribeAndDumpWith(world, () => world.savePeople({ id: 'bea', name: 'Bea' }));
    expectCopyEqualsPublisher(world);
  });

  it('with someone deleted before the dump reads them', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' }, { id: 'bea', name: 'Bea' });
    await subscribeAndDumpWith(world, () => world.deletePerson('bea'));
    expectCopyEqualsPublisher(world);
  });

  it('with someone deleted after the dump read them', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: 'Ana' }, { id: 'bea', name: 'Bea' });
    await subscribeAndDumpWith(world, async () => undefined);
    await world.deletePerson('bea');
    await world.settle();
    expectCopyEqualsPublisher(world);
  });

  it('reads the dump in pages', async () => {
    const world = createWorld();
    const people = Array.from({ length: 250 }, (_, index) => ({
      id: `p${String(index).padStart(3, '0')}`,
      name: `P${index}`,
    }));
    await world.savePeople(...people);
    await world.settle();
    expect(world.copy.byId.size).toBe(250);
    const dumps = world.network.requests.filter((request) => request.url.includes('/dump'));
    expect(dumps.length).toBeGreaterThanOrEqual(3);
  });
});

describe('delivering in batches', () => {
  it('delivers at most 100 events per batch, in order, until none is pending', async () => {
    const world = createWorld();
    await world.settle();
    const people = Array.from({ length: 230 }, (_, index) => ({
      id: `p${index}`,
      name: `P${index}`,
    }));
    await world.savePeople(...people);
    await world.settle();
    const deliveries = world.network.requests.filter((request) =>
      request.url.endsWith('/deliveries'),
    );
    expect(deliveries).toHaveLength(3);
    expect(world.copy.applied.map(({ subject }) => subject)).toEqual(people.map(({ id }) => id));
  });

  it('applies a repeated event once and keeps the latest version', async () => {
    const world = createWorld();
    await world.settle();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    const subscription = [...world.publisherStore.subscriptions.values()][0];
    if (subscription === undefined) throw new Error('no subscription');
    // The publisher did not hear the acceptance and sends the batch again.
    world.publisherStore.subscriptions.set(subscription.id, {
      ...subscription,
      acceptedUpTo: 0,
      revision: subscription.revision + 1,
    });
    await world.settle();
    expect(world.copy.applied).toHaveLength(1);
  });
});

describe('the routes', () => {
  async function call(world: World, path: string, init: RequestInit = {}) {
    const response = await world.publisher.handleRequest(
      new Request(`${PUBLISHER_URL}${path}`, init),
    );
    return {
      status: response.status,
      body: (await response.json()) as { error: { code: string; message: string } },
    };
  }

  it.each([
    ['without credentials', undefined, 'missing-credentials'],
    ['with a malformed token', 'Bearer what', 'malformed-token'],
    [
      'from an application it does not know',
      'Bearer test-application stranger-worker',
      'unknown-application',
    ],
  ])('refuses a call %s, with its reason, on every route', async (_, authorization, reason) => {
    const world = createWorld();
    const headers: Record<string, string> = authorization === undefined ? {} : { authorization };
    for (const [path, method] of [
      ['/v1/subscriptions', 'POST'],
      ['/v1/subscriptions/6f1c2b9a-8e4d-4f30-92ab-45cd00000000', 'DELETE'],
      ['/v1/subscriptions/6f1c2b9a-8e4d-4f30-92ab-45cd00000000/dump?type=person.changed.v1', 'GET'],
      ['/v1/subscriptions/6f1c2b9a-8e4d-4f30-92ab-45cd00000000/activate', 'POST'],
    ] as const) {
      const answer = await call(world, path, { method, headers });
      expect(answer).toEqual({
        status: 401,
        body: { error: { code: reason, message: expect.any(String) } },
      });
    }
    const delivery = await world.subscriber.handleRequest(
      new Request(`${SUBSCRIBER_URL}/v1/deliveries`, { method: 'POST', headers, body: '{}' }),
    );
    expect(delivery.status).toBe(401);
    expect(world.publisherStore.subscriptions.size).toBe(0);
  });

  it('refuses another application on the list of no publisher', async () => {
    const world = createWorld();
    const answer = await call(world, '/v1/subscriptions', {
      method: 'POST',
      headers: {
        authorization: `Bearer test-application ${OUTSIDER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        types: [PERSON_CHANGED],
        deliveryUrl: 'https://outsider.test/v1/deliveries',
      }),
    });
    expect(answer.status).toBe(403);
    expect(answer.body.error.code).toBe('not-authorized');
  });

  it.each([
    [
      'with no subject',
      { person: { id: '', name: 'Ana' }, version: 1 },
      `${PERSON_CHANGED}: an item has no subject`,
    ],
    [
      'with no positive version',
      { person: { id: 'ana', name: 'Ana' }, version: 0 },
      `${PERSON_CHANGED}: subject ana has no positive version`,
    ],
    [
      'whose data does not satisfy its schema',
      { person: { id: 'ana', name: 42 }, version: 1 },
      `${PERSON_CHANGED}: subject ana, version 1, does not satisfy its schema at name`,
    ],
  ])(
    'answers 500 to a page with an item %s, naming the type, the aggregate and the fields, and the publisher reports it',
    async (_, corrupted, message) => {
      const world = createWorld();
      const { id } = (
        await publisherOf(world).subscribe(SUBSCRIBER, {
          types: [PERSON_CHANGED, PERSON_DELETED],
          deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries`,
        })
      )
        ._unsafeUnwrap()
        ._unsafeUnwrap();
      world.people.corrupt(corrupted);
      const answer = await call(world, `/v1/subscriptions/${id}/dump?type=${PERSON_CHANGED}`, {
        headers: { authorization: `Bearer test-application ${SUBSCRIBER}` },
      });
      expect(answer).toEqual({
        status: 500,
        body: { error: { code: 'invalid-dump-item', message } },
      });
      expect(world.publisherReporter.kinds()).toEqual(['invalid-dump-item']);
    },
  );

  it('answers 404 to a route that does not exist and 405 to a wrong method', async () => {
    const world = createWorld();
    expect((await call(world, '/v2/subscriptions', { method: 'POST' })).status).toBe(404);
    const auth = { authorization: `Bearer test-application ${SUBSCRIBER}` };
    expect((await call(world, '/v1/subscriptions', { method: 'GET', headers: auth })).status).toBe(
      405,
    );
  });
});

const DAY = 24 * 60 * 60 * 1000;

describe('retention', () => {
  it.each([
    { retention: 'left out, 30 days', retentionMs: undefined, periodMs: 30 * DAY },
    { retention: 'one hour', retentionMs: 60 * 60 * 1000, periodMs: 60 * 60 * 1000 },
    { retention: 'one millisecond, the shortest', retentionMs: 1, periodMs: 1 },
    { retention: '90 days', retentionMs: 90 * DAY, periodMs: 90 * DAY },
    { retention: '719,162 days, the longest', retentionMs: 719_162 * DAY, periodMs: 719_162 * DAY },
  ])(
    'with a retention of $retention, deletes an event accepted by every subscriber just after it and not before, and never one still pending',
    async ({ retentionMs, periodMs }) => {
      const world = createWorld(retentionMs === undefined ? {} : { retentionMs });
      await world.settle();
      await world.savePeople({ id: 'ana', name: 'Ana' });
      await world.settle();
      world.network.takeDown(SUBSCRIBER_URL);
      await world.savePeople({ id: 'bea', name: 'Bea' });
      await world.pass();
      world.clock.advance(periodMs);
      expect((await publisherOf(world).deleteDeliveredEvents())._unsafeUnwrap()).toBe(0);
      world.clock.advance(1);
      expect((await publisherOf(world).deleteDeliveredEvents())._unsafeUnwrap()).toBe(1);
      expect(world.publisherStore.log.map(({ subject }) => subject)).toEqual(['bea']);
      // However long the subscriber takes to accept it, the pending one stays.
      world.clock.advance(365 * DAY);
      expect((await publisherOf(world).deleteDeliveredEvents())._unsafeUnwrap()).toBe(0);
      expect(world.publisherStore.log.map(({ subject }) => subject)).toEqual(['bea']);
      // Once accepted, it is long past its retention and goes.
      world.network.bringUp(SUBSCRIBER_URL);
      await world.settle();
      expect((await publisherOf(world).deleteDeliveredEvents())._unsafeUnwrap()).toBe(1);
      expect(world.publisherStore.log).toEqual([]);
    },
  );

  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    719_162 * DAY + 1,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
  ])(
    'refuses a retention of %s milliseconds, which is not a positive whole number up to 719,162 days',
    (retentionMs) => {
      const created = createEventExchange<MemoryTransaction>({
        application: PUBLISHER,
        basePath: '',
        callerIdentifier: testCallerIdentifier([]),
        credentials: testCredentials(PUBLISHER),
        reporter: new RecordingReporter(),
        leases: new MemoryLeaseStore(),
        publisher: {
          eventTypes: [{ type: PERSON_CHANGED, schema: personChanged }],
          allowList: {},
          store: new MemoryPublisherStore(),
          retentionMs,
        },
      });
      expect(created._unsafeUnwrapErr()).toEqual({
        kind: 'invalid-configuration',
        problems: [expect.stringContaining('retention must be a positive whole number')],
      });
    },
  );

  it('runs once a day, under the lease', async () => {
    const world = createWorld();
    await world.settle();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    world.clock.advance(31 * DAY);
    await world.publisher.runners.publisher?.tick();
    expect(world.publisherStore.log).toEqual([]);
  });
});

describe('retiring a type', () => {
  it('refuses to start while a type no longer published still has subscribers, naming them', async () => {
    const world = createWorld();
    await world.settle();
    const withoutDeleted = createEventExchange<MemoryTransaction>({
      application: PUBLISHER,
      basePath: '/event-exchange',
      callerIdentifier: testCallerIdentifier([SUBSCRIBER]),
      credentials: testCredentials(PUBLISHER),
      reporter: new RecordingReporter(),
      leases: new MemoryLeaseStore(),
      publisher: {
        eventTypes: [{ type: PERSON_CHANGED, schema: personChanged }],
        allowList: { [SUBSCRIBER]: [PERSON_CHANGED] },
        store: world.publisherStore,
      },
    })._unsafeUnwrap();
    expect((await withoutDeleted.start())._unsafeUnwrapErr()).toEqual({
      kind: 'retired-type-still-subscribed',
      type: PERSON_DELETED,
      subscribers: [SUBSCRIBER],
    });
  });
});

describe('the configuration', () => {
  it('is refused when it names what does not exist', () => {
    const created = createEventExchange<MemoryTransaction>({
      application: 'People Service',
      basePath: '',
      callerIdentifier: testCallerIdentifier([]),
      credentials: testCredentials('people-web-service'),
      reporter: new RecordingReporter(),
      leases: new MemoryLeaseStore(),
      publisher: {
        eventTypes: [{ type: 'person.changed', schema: personChanged }],
        allowList: { [SUBSCRIBER]: ['person.deleted.v1'] },
        store: new MemoryPublisherStore(),
      },
    });
    expect(created._unsafeUnwrapErr().problems).toHaveLength(3);
  });
});

describe('the command line', () => {
  it('shows the state of each queue on both sides', async () => {
    const world = createWorld();
    await world.settle();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    const publisherStatus = await world.publisher.commandLine(['status']);
    expect(publisherStatus.exitCode).toBe(0);
    expect(publisherStatus.output).toContain(`to ${SUBSCRIBER}`);
    expect(publisherStatus.output).toContain('pending: 1');
    const subscriberStatus = await world.subscriber.commandLine(['status']);
    expect(subscriberStatus.output).toContain(`from ${PUBLISHER}`);
  });

  it('refuses to resume what is not stopped, or what does not exist', async () => {
    const world = createWorld();
    await world.settle();
    expect(await world.publisher.commandLine(['resume', world.subscriptionId()])).toMatchObject({
      exitCode: 1,
    });
    expect(
      await world.publisher.commandLine(['unsubscribe', '6f1c2b9a-8e4d-4f30-92ab-45cd00000000']),
    ).toMatchObject({
      exitCode: 1,
      output: expect.stringContaining('no such subscription'),
    });
  });

  it('unsubscribes from the subscriber, at the publisher too', async () => {
    const world = createWorld();
    await world.settle();
    const id = world.subscriptionId();
    expect(await world.subscriber.commandLine(['unsubscribe', id])).toMatchObject({ exitCode: 0 });
    expect(world.publisherStore.subscriptions.size).toBe(0);
    expect(world.subscriberStore.subscriptions.size).toBe(0);
  });

  it('prints its usage for anything else', async () => {
    const world = createWorld();
    expect(await world.publisher.commandLine(['explode'])).toMatchObject({ exitCode: 2 });
  });
});

describe('what the review found', () => {
  it('answers a path with a malformed escape as a route that does not exist', async () => {
    const world = createWorld();
    const response = await world.publisher.handleRequest(
      new Request(`${PUBLISHER_URL}/v1/subscriptions/%E0%A4%A`, { method: 'DELETE' }),
    );
    expect(response.status).toBe(404);
  });

  it('refuses a subscriber that receives over plain HTTP, unless allowed', async () => {
    const world = createWorld();
    const outcome = await publisherOf(world).subscribe(SUBSCRIBER, {
      types: [PERSON_CHANGED],
      deliveryUrl: 'http://school.test/v1/deliveries',
    });
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toMatchObject({ kind: 'invalid-request' });
  });

  it.each([
    ['expired-token', true],
    ['invalid-token', true],
    ['unknown-application', false],
    ['wrong-audience', false],
    ['person-token', false],
  ])(
    'after a refusal for %s, forgets the credential only if a new one could fix it: %s',
    async (code, forgets) => {
      const forgotten: string[] = [];
      const client = createHttpSubscriberClient({
        credentials: {
          authorizationFor: () => okAsync('Bearer refused'),
          forget: (application) => {
            forgotten.push(application);
            return okAsync(undefined);
          },
        },
        fetch: async () =>
          new Response(JSON.stringify({ error: { code, message: 'no' } }), { status: 401 }),
      });
      const outcome = await client.deliver(
        { subscriber: SUBSCRIBER, deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries` },
        { subscriptionId: '6f1c2b9a-8e4d-4f30-92ab-45cd00000000', events: [] },
      );
      expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: 'credentials-rejected' });
      expect(forgotten).toEqual(forgets ? [SUBSCRIBER] : []);
    },
  );

  it('forgets a refused credential once until a call succeeds, so a misconfiguration cannot spend the token quota', async () => {
    const forgotten: string[] = [];
    const answers = [401, 401, 401, 200, 401];
    const client = createHttpSubscriberClient({
      credentials: {
        authorizationFor: () => okAsync('Bearer token'),
        forget: (application) => {
          forgotten.push(application);
          return okAsync(undefined);
        },
      },
      fetch: async () => {
        const status = answers.shift() ?? 200;
        return status === 200
          ? new Response(JSON.stringify({ acceptedUpTo: 0 }), { status })
          : new Response(JSON.stringify({ error: { code: 'invalid-token', message: 'no' } }), {
              status,
            });
      },
    });
    const deliver = () =>
      client.deliver(
        { subscriber: SUBSCRIBER, deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries` },
        { subscriptionId: '6f1c2b9a-8e4d-4f30-92ab-45cd00000000', events: [] },
      );
    for (let attempt = 0; attempt < 3; attempt++) await deliver();
    expect(forgotten).toEqual([SUBSCRIBER]);
    await deliver();
    await deliver();
    expect(forgotten).toEqual([SUBSCRIBER, SUBSCRIBER]);
  });

  it('refuses a batch size a subscriber would refuse', () => {
    const created = createEventExchange<MemoryTransaction>({
      application: PUBLISHER,
      basePath: '',
      callerIdentifier: testCallerIdentifier([]),
      credentials: testCredentials(PUBLISHER),
      reporter: new RecordingReporter(),
      leases: new MemoryLeaseStore(),
      publisher: {
        eventTypes: [{ type: PERSON_CHANGED, schema: personChanged }],
        allowList: {},
        store: new MemoryPublisherStore(),
      },
    });
    expect(created.isOk()).toBe(true);
    const tooBig = createPublisher({
      application: PUBLISHER,
      eventTypes: [{ type: PERSON_CHANGED, schema: personChanged }],
      allowList: {},
      store: new MemoryPublisherStore(),
      subscriberClient: { deliver: () => okAsync({ acceptedUpTo: 0 }) },
      reporter: new RecordingReporter(),
      batchSize: 101,
    });
    expect(tooBig._unsafeUnwrapErr().problems).toEqual([expect.stringContaining('batch size')]);
  });
});
