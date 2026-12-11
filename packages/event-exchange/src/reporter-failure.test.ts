import { errAsync } from 'neverthrow';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { toEnvelope, type LoggedEvent } from './events.js';
import type { ReportedFailure, StoreFailure } from './ports.js';
import { report } from './reporting.js';
import { createRunner } from './runner.js';
import { PERMANENT_WAITS_MS } from './subscriptions.js';
import { ManualClock, MemoryLeaseStore } from './testing/index.js';
import {
  PERSON_CHANGED,
  PERSON_DELETED,
  PUBLISHER,
  PUBLISHER_URL,
  SUBSCRIBER,
  SUBSCRIBER_URL,
  ThrowingReporter,
  createWorld,
  type World,
} from './__tests__/world.js';

/*
 * A reporter that fails — error tracking down, or an `async` reporter that rejects — stops
 * nothing: every call to it in the library, in the publisher, the subscriber and the runner,
 * goes on as it would with a reporter that works, and what it could not report goes to
 * standard error together with why it could not. One row per place that reports, each with
 * a reporter that throws and one that rejects; the cells are in docs/state-model.md.
 */

const HOUR = 60 * 60 * 1000;
const BOTH = [PERSON_CHANGED, PERSON_DELETED];

let standardError: MockInstance<typeof console.error>;

afterEach(() => {
  vi.restoreAllMocks();
});

function silenceStandardError(): void {
  standardError = vi.spyOn(console, 'error').mockImplementation(function swallow() {
    return undefined;
  });
}

/** An application that refuses every credential. */
function unauthorized(): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify({ error: { code: 'invalid-token', message: 'no' } }), {
      status: 401,
    }),
  );
}

function publisherSubscription(world: World) {
  const subscription = world.publisherStore.subscriptions.get(world.subscriptionId());
  if (subscription === undefined) throw new Error('no subscription in the publisher');
  return subscription;
}

function localSubscription(world: World) {
  const [subscription] = world.subscriberStore.subscriptions.values();
  if (subscription === undefined) throw new Error('no subscription in the subscriber');
  return subscription;
}

/** A pass of the publisher's runner that must finish, with or without the lease. */
async function publisherPass(world: World): Promise<void> {
  const pass = await world.publisher.runners.publisher?.tick();
  expect(pass?.isOk()).toBe(true);
}

async function subscriberPass(world: World): Promise<void> {
  const pass = await world.subscriber.runners.subscriber?.tick();
  expect(pass?.isOk()).toBe(true);
}

function event(position: number, subject: string): LoggedEvent {
  return {
    id: crypto.randomUUID(),
    source: PUBLISHER,
    type: PERSON_CHANGED,
    subject,
    subjectVersion: position,
    time: new Date('2026-12-08T10:00:00.000Z'),
    position,
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    data: { id: subject, name: subject },
  };
}

/** A subscriber that only reacts, with one event received that its handler keeps retrying. */
async function withAnEventNotProcessed(errorTracking: 'throws' | 'rejects'): Promise<World> {
  const world = createWorld({ errorTracking, initialCopy: false });
  await world.settle();
  world.copy.failWith = { kind: 'transient', reason: 'the database is busy' };
  await world.subscriber.subscriber?.receive(PUBLISHER, {
    subscription: localSubscription(world).id,
    events: [toEnvelope(event(1, 'ana'))],
  });
  await subscriberPass(world);
  expect(world.subscriberStore.inboxes.get(localSubscription(world).id)).toHaveLength(1);
  return world;
}

interface Row {
  /** Where the library reports it. */
  readonly site: string;
  /** Builds the world, with the reporter given, up to just before the report. */
  readonly arrange: (errorTracking: 'throws' | 'rejects') => Promise<World>;
  /** Drives the runners until the cell reports; every pass must finish. */
  readonly provoke: (world: World) => Promise<void>;
  readonly reporter: (world: World) => { readonly reported: readonly ReportedFailure[] };
  /** What the cell leaves behind, the same as with a reporter that works. */
  readonly then: (world: World) => Promise<void> | void;
}

/**
 * Every kind of failure the library reports, with each place that reports it: a new kind
 * does not compile until its places are here.
 */
const whereReported: { readonly [Kind in ReportedFailure['kind']]: readonly Row[] } = {
  'delivery-stopped': [
    {
      site: 'the publisher, stopping a delivery',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        await world.settle();
        await world.savePeople({ id: 'ana', name: 'Ana' });
        world.subscriberStore.subscriptions.clear();
        return world;
      },
      async provoke(world) {
        await publisherPass(world);
        for (const wait of PERMANENT_WAITS_MS) {
          world.clock.advance(wait);
          await publisherPass(world);
        }
      },
      reporter: (world) => world.publisherReporter,
      then(world) {
        expect(publisherSubscription(world).status.kind).toBe('stopped');
        expect(publisherSubscription(world).acceptedUpTo).toBe(0);
      },
    },
  ],
  'credentials-rejected': [
    {
      site: 'the publisher, delivering',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        await world.settle();
        await world.savePeople({ id: 'ana', name: 'Ana' });
        world.network.register(SUBSCRIBER_URL, unauthorized);
        return world;
      },
      provoke: publisherPass,
      reporter: (world) => world.publisherReporter,
      then(world) {
        // The refused delivery still counts as a permanent failure, retried later.
        expect(publisherSubscription(world).status).toMatchObject({
          kind: 'active',
          health: { kind: 'retrying', permanentFailures: 1 },
        });
      },
    },
    {
      site: 'the subscriber, subscribing',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        world.network.register(PUBLISHER_URL, unauthorized);
        return world;
      },
      provoke: subscriberPass,
      reporter: (world) => world.subscriberReporter,
      then(world) {
        // The attempt still counts, and subscribing is retried later.
        expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)).toMatchObject({
          kind: 'pending',
          attempts: 1,
        });
      },
    },
  ],
  'availability-signal-failing': [
    {
      site: 'the subscriber, signalling its availability',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking, signals: true });
        world.subscriberSignals.answer = { kind: 'refused', status: 404, message: 'not found' };
        return world;
      },
      provoke: subscriberPass,
      reporter: (world) => world.subscriberReporter,
      then(world) {
        // The pass went on past the signal: it subscribed.
        expect(world.subscriberSignals.given).toHaveLength(1);
        expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)).toMatchObject({
          kind: 'subscribed',
        });
      },
    },
  ],
  'subscriber-no-longer-authorized': [
    {
      site: 'the publisher, before delivering',
      async arrange(errorTracking) {
        const allowList: Record<string, readonly string[]> = { [SUBSCRIBER]: BOTH };
        const world = createWorld({ errorTracking, allowList });
        await world.settle();
        delete allowList[SUBSCRIBER];
        return world;
      },
      provoke: publisherPass,
      reporter: (world) => world.publisherReporter,
      then(world) {
        expect(publisherSubscription(world).status).toMatchObject({
          kind: 'stopped',
          lastError: expect.stringContaining('no longer authorized'),
        });
      },
    },
  ],
  'delivery-failing-for-an-hour': [
    {
      site: 'the publisher, retrying a delivery',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        await world.settle();
        await world.savePeople({ id: 'ana', name: 'Ana' });
        world.network.takeDown(SUBSCRIBER_URL);
        return world;
      },
      async provoke(world) {
        for (let minutes = 0; minutes <= 70; minutes += 5) {
          await publisherPass(world);
          world.clock.advance(5 * 60 * 1000);
        }
      },
      reporter: (world) => world.publisherReporter,
      async then(world) {
        expect(publisherSubscription(world).status).toMatchObject({
          kind: 'active',
          health: { kind: 'retrying', longFailureReported: true },
        });
        world.network.bringUp(SUBSCRIBER_URL);
        world.clock.advance(HOUR);
        await publisherPass(world);
        expect(publisherSubscription(world).acceptedUpTo).toBe(1);
      },
    },
  ],
  'initial-copy-stuck': [
    {
      site: 'the publisher, waiting for an activation',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        const publisher = world.publisher.publisher;
        await publisher?.subscribe(SUBSCRIBER, {
          types: BOTH,
          deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries`,
        });
        world.clock.advance(24 * HOUR);
        return world;
      },
      async provoke(world) {
        await publisherPass(world);
        await publisherPass(world);
      },
      reporter: (world) => world.publisherReporter,
      then(world) {
        expect(publisherSubscription(world).status).toEqual({
          kind: 'initial-copy',
          staleReported: true,
        });
      },
    },
  ],
  'subscription-refused': [
    {
      site: 'the subscriber, subscribing',
      arrange: async (errorTracking) => createWorld({ errorTracking, allowList: {} }),
      async provoke(world) {
        await subscriberPass(world);
        world.clock.advance(60_000);
        await subscriberPass(world);
      },
      reporter: (world) => world.subscriberReporter,
      then(world) {
        expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)).toMatchObject({
          kind: 'pending',
          attempts: 2,
          refusalReported: true,
        });
      },
    },
  ],
  'subscribing-failing-for-an-hour': [
    {
      site: 'the subscriber, retrying a subscription',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        world.network.takeDown(PUBLISHER_URL);
        return world;
      },
      async provoke(world) {
        for (let minutes = 0; minutes <= 130; minutes += 10) {
          await subscriberPass(world);
          world.clock.advance(10 * 60 * 1000);
        }
      },
      reporter: (world) => world.subscriberReporter,
      async then(world) {
        expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)).toMatchObject({
          kind: 'pending',
          longFailureReported: true,
        });
        world.network.bringUp(PUBLISHER_URL);
        world.clock.advance(HOUR);
        await world.settle();
        expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)?.kind).toBe(
          'subscribed',
        );
      },
    },
  ],
  'processing-stopped': [
    {
      site: 'the subscriber, stopping an inbox',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        await world.settle();
        await world.subscriber.subscriber?.receive(PUBLISHER, {
          subscription: localSubscription(world).id,
          events: [toEnvelope(event(1, 'ana'))],
        });
        world.copy.failWith = { kind: 'permanent', reason: 'ana cannot be stored' };
        return world;
      },
      async provoke(world) {
        await subscriberPass(world);
        for (const wait of PERMANENT_WAITS_MS) {
          world.clock.advance(wait);
          await subscriberPass(world);
        }
      },
      reporter: (world) => world.subscriberReporter,
      then(world) {
        expect(localSubscription(world).processing).toMatchObject({
          kind: 'stopped',
          lastError: 'ana cannot be stored',
        });
        expect(world.subscriberStore.inboxes.get(localSubscription(world).id)).toHaveLength(1);
      },
    },
  ],
  'processing-failing-for-an-hour': [
    {
      site: 'the subscriber, retrying an inbox',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        await world.settle();
        await world.subscriber.subscriber?.receive(PUBLISHER, {
          subscription: localSubscription(world).id,
          events: [toEnvelope(event(1, 'ana'))],
        });
        world.copy.failWith = { kind: 'transient', reason: 'not yet' };
        return world;
      },
      async provoke(world) {
        for (let minutes = 0; minutes <= 70; minutes += 5) {
          await subscriberPass(world);
          world.clock.advance(5 * 60 * 1000);
        }
      },
      reporter: (world) => world.subscriberReporter,
      async then(world) {
        expect(localSubscription(world).processing).toMatchObject({
          kind: 'running',
          health: { kind: 'retrying', longFailureReported: true },
        });
        world.copy.failWith = undefined;
        world.clock.advance(HOUR);
        await subscriberPass(world);
        expect(world.copy.byId.has('ana')).toBe(true);
      },
    },
  ],
  'runner-failing-for-an-hour': [
    {
      site: 'the runner, its database down',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        await world.settle();
        await world.savePeople({ id: 'ana', name: 'Ana' });
        world.publisherStore.outage.start();
        return world;
      },
      async provoke(world) {
        for (let minutes = 0; minutes <= 70; minutes += 10) {
          // The database is down: each pass fails, and says so instead of rejecting.
          const pass = await world.publisher.runners.publisher?.tick();
          expect(pass?.isErr()).toBe(true);
          world.clock.advance(10 * 60 * 1000);
        }
      },
      reporter: (world) => world.publisherReporter,
      async then(world) {
        world.publisherStore.outage.end();
        await publisherPass(world);
        expect(publisherSubscription(world).acceptedUpTo).toBe(1);
      },
    },
  ],
  'invalid-dump-item': [
    {
      site: 'the publisher, serving a page of its dump',
      async arrange(errorTracking) {
        const world = createWorld({ errorTracking });
        world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
        return world;
      },
      async provoke(world) {
        await subscriberPass(world);
      },
      reporter: (world) => world.publisherReporter,
      async then(world) {
        // The subscriber is still told why, not a 500, and copies once the item is fixed.
        expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)).toMatchObject({
          kind: 'pending',
          lastError: expect.stringContaining('invalid-dump-item'),
        });
        await world.savePeople({ id: 'ana', name: 'Ana' });
        world.clock.advance(HOUR);
        await world.settle();
        expect(world.copy.byId.get('ana')).toEqual({
          person: { id: 'ana', name: 'Ana' },
          version: 2,
        });
      },
    },
  ],
  'unprocessed-events-discarded': [
    {
      site: 'the subscriber, replacing a subscription with events in its inbox',
      async arrange(errorTracking) {
        const world = await withAnEventNotProcessed(errorTracking);
        // The publisher lost its side: at the next start it creates another one.
        world.publisherStore.subscriptions.clear();
        world.restartSubscriber({ initialCopy: false });
        return world;
      },
      async provoke(world) {
        await subscriberPass(world);
      },
      reporter: (world) => world.subscriberReporter,
      then(world) {
        const replaced = [...world.subscriberStore.subscriptions.keys()];
        expect(replaced).toEqual([world.subscriptionId()]);
        expect(world.subscriberStore.inboxes.get(world.subscriptionId())).toEqual([]);
        expect(world.subscriberStore.inboxes.size).toBe(1);
      },
    },
    {
      site: 'the subscriber, unsubscribing with events in its inbox',
      arrange: withAnEventNotProcessed,
      async provoke(world) {
        const unsubscribed = await world.subscriber.commandLine([
          'unsubscribe',
          localSubscription(world).id,
        ]);
        expect(unsubscribed.exitCode).toBe(0);
      },
      reporter: (world) => world.subscriberReporter,
      then(world) {
        expect(world.subscriberStore.subscriptions.size).toBe(0);
        expect(world.subscriberStore.inboxes.size).toBe(0);
      },
    },
  ],
  // Reported by `nodeListener`, whose cells, a reporter that throws or rejects included, are
  // in http/node.test.ts.
  'request-failed': [],
};

const cells = Object.entries(whereReported).flatMap(function cellsOf([kind, rowsOfKind]) {
  return rowsOfKind.flatMap(function bothWaysOfFailing(row) {
    return (['throws', 'rejects'] as const).map(
      (errorTracking) => [kind, row.site, errorTracking, row] as const,
    );
  });
});

describe('a reporter that fails', () => {
  it.each(cells)(
    'on %s, in %s, when it %s, stops nothing, and what it failed on goes to standard error',
    async (kind, _site, errorTracking, row) => {
      silenceStandardError();
      const world = await row.arrange(errorTracking);

      await row.provoke(world);

      expect(row.reporter(world).reported.map((failure) => failure.kind)).toEqual([kind]);
      await vi.waitFor(function reachesStandardError() {
        expect(standardError).toHaveBeenCalledWith(
          'event-exchange: the failure reporter failed on',
          expect.objectContaining({ kind }),
          // What it threw, by its class: its text can quote what it was handed.
          'Error',
        );
      });
      await row.then(world);
    },
  );
});

describe('a runner whose reporter fails', () => {
  it('keeps running its passes after the report fails, and stops when asked', async () => {
    silenceStandardError();
    const clock = new ManualClock();
    const down: StoreFailure = {
      kind: 'store-failure',
      operation: 'list subscriptions',
      cause: new Error('the database is down'),
    };
    let passes = 0;
    const reporter = new ThrowingReporter();
    const runner = createRunner({
      role: 'publisher',
      leases: new MemoryLeaseStore(),
      clock,
      reporter,
      intervalMs: 1,
      steps: [
        function failingStep() {
          passes += 1;
          clock.advance(10 * 60 * 1000);
          return errAsync(down);
        },
      ],
    });

    runner.start();
    await vi.waitFor(function passesAfterTheReport() {
      expect(reporter.kinds()).toEqual(['runner-failing-for-an-hour']);
      expect(passes).toBeGreaterThan(10);
    });
    await expect(runner.stop()).resolves.toBeUndefined();
  });
});

describe('report', () => {
  it.each([
    [
      'throws nothing in particular',
      function throwsUndefined(): void {
        throw undefined;
      },
    ],
    [
      'rejects with nothing',
      function rejectsWithNothing(): Promise<void> {
        return Promise.reject(undefined);
      },
    ],
  ])('says the reporter failed even when it %s', async (_situation, failing) => {
    silenceStandardError();
    const failure: ReportedFailure = {
      kind: 'credentials-rejected',
      towards: SUBSCRIBER,
      message: 'refused',
    };

    report({ report: failing }, failure);

    await vi.waitFor(function reachesStandardError() {
      expect(standardError).toHaveBeenCalledWith(
        'event-exchange: the failure reporter failed on',
        failure,
        'undefined',
      );
    });
  });
});
