import { okAsync } from 'neverthrow';
import { describe, expect, it } from 'vitest';
import type { Availability, AvailabilitySituation } from './availability.js';
import { PERMANENT_WAITS_MS } from './subscriptions.js';
import { createRunner } from './runner.js';
import { ManualClock, MemoryLeaseStore, RecordingReporter } from './testing/index.js';
import {
  OUTSIDER,
  PERSON_CHANGED,
  PERSON_DELETED,
  PUBLISHER,
  PUBLISHER_URL,
  SUBSCRIBER,
  SUBSCRIBER_URL,
  createWorld,
  type World,
} from './__tests__/world.js';

/*
 * The availability each application signals, once a minute, cell by cell: the five situations
 * of decision 19 (as changed by David on 2026-12-11) open when their condition holds and clear
 * when it does; retries, failures shorter than an hour and refused callers open nothing. The
 * tables are in docs/state-model.md, «Availability».
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const BOTH = [PERSON_CHANGED, PERSON_DELETED];

/** An application that refuses every credential. */
function unauthorized(): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify({ error: { code: 'invalid-token', message: 'no' } }), {
      status: 401,
    }),
  );
}

/*
 * The signal is the first step of a pass, so it says what the passes before it left: a pass
 * of work, then, a minute later, the pass that signals it.
 */

/** A pass of the publisher's runner, and a minute later what it signals. */
async function publisherSignals(world: World): Promise<Availability | undefined> {
  await world.publisher.runners.publisher?.tick();
  world.clock.advance(MINUTE);
  await world.publisher.runners.publisher?.tick();
  return world.publisherSignals.last();
}

/** A pass of the subscriber's runner, and a minute later what it signals. */
async function subscriberSignals(world: World): Promise<Availability | undefined> {
  await world.subscriber.runners.subscriber?.tick();
  world.clock.advance(MINUTE);
  await world.subscriber.runners.subscriber?.tick();
  return world.subscriberSignals.last();
}

/** Passes, a minute apart, until the publisher has delivered everything it had pending. */
async function untilDelivered(world: World): Promise<void> {
  for (let minutes = 0; minutes < 120; minutes += 1) {
    await world.publisher.runners.publisher?.tick();
    const [subscription] = world.publisherStore.subscriptions.values();
    if (
      subscription?.status.kind === 'active' &&
      subscription.status.health.kind === 'healthy' &&
      subscription.acceptedUpTo > 0
    )
      return;
    world.clock.advance(MINUTE);
  }
  throw new Error('nothing was delivered');
}

function kinds(availability: Availability | undefined): readonly string[] {
  if (availability === undefined) throw new Error('nothing was signalled');
  switch (availability.kind) {
    case 'available':
      return [];
    case 'unavailable':
      return availability.situations.map((situation: AvailabilitySituation) => situation.kind);
  }
}

async function settled(options: Parameters<typeof createWorld>[0] = {}): Promise<World> {
  const world = createWorld({ signals: true, ...options });
  await world.settle();
  return world;
}

describe('an application with nothing wrong', () => {
  it('signals «available», named after itself, in the publisher and in the subscriber', async () => {
    const world = await settled();
    expect(await publisherSignals(world)).toEqual({ kind: 'available', application: PUBLISHER });
    expect(await subscriberSignals(world)).toEqual({ kind: 'available', application: SUBSCRIBER });
  });

  it('signals once a minute, however many passes the runner makes', async () => {
    const world = await settled();
    const before = world.subscriberSignals.given.length;
    for (let second = 0; second < 59; second += 1) {
      world.clock.advance(1000);
      await world.subscriber.runners.subscriber?.tick();
    }
    expect(world.subscriberSignals.given.length - before).toBeLessThanOrEqual(1);
    world.clock.advance(MINUTE);
    await world.subscriber.runners.subscriber?.tick();
    expect(world.subscriberSignals.given.length - before).toBeGreaterThanOrEqual(1);
  });

  it('signals nothing when no signal is configured', async () => {
    const world = createWorld();
    await world.settle();
    await publisherSignals(world);
    await subscriberSignals(world);
    expect(world.publisherSignals.given).toEqual([]);
    expect(world.subscriberSignals.given).toEqual([]);
  });
});

describe('a delivery, in its publisher', () => {
  async function withPending(): Promise<World> {
    const world = await settled();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    return world;
  }

  it('opens nothing while it retries for less than an hour, and nothing once it recovers', async () => {
    const world = await withPending();
    world.network.takeDown(SUBSCRIBER_URL);
    for (let minutes = 0; minutes < 55; minutes += 1)
      expect(kinds(await publisherSignals(world))).toEqual([]);
    world.network.bringUp(SUBSCRIBER_URL);
    await untilDelivered(world);
    expect(kinds(await publisherSignals(world))).toEqual([]);
  });

  it('is failing for an hour once it has retried for an hour, and clears once it recovers', async () => {
    const world = await withPending();
    world.network.takeDown(SUBSCRIBER_URL);
    let last: Availability | undefined;
    for (let minutes = 0; minutes <= 65; minutes += 1) last = await publisherSignals(world);
    expect(last).toMatchObject({
      kind: 'unavailable',
      application: PUBLISHER,
      situations: [
        {
          kind: 'failing-for-an-hour',
          queue: {
            kind: 'delivery',
            subscriptionId: world.subscriptionId(),
            subscriber: SUBSCRIBER,
          },
        },
      ],
    });
    world.network.bringUp(SUBSCRIBER_URL);
    await untilDelivered(world);
    expect(kinds(await publisherSignals(world))).toEqual([]);
  });

  it('is stopped once a permanent failure outlived its retries, and clears once resumed and delivered', async () => {
    const world = await withPending();
    // The subscriber lost its copy of the subscription: every delivery is refused.
    const lost = new Map(world.subscriberStore.subscriptions);
    world.subscriberStore.subscriptions.clear();
    await world.publisher.runners.publisher?.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      world.clock.advance(wait);
      await world.publisher.runners.publisher?.tick();
    }
    const stopped = await publisherSignals(world);
    expect(stopped).toMatchObject({
      kind: 'unavailable',
      situations: [{ kind: 'queue-stopped', queue: { kind: 'delivery' } }],
    });
    for (const [id, subscription] of lost)
      world.subscriberStore.subscriptions.set(id, subscription);
    expect((await world.publisher.publisher!.resume(world.subscriptionId()))._unsafeUnwrap()).toBe(
      'resumed',
    );
    await world.publisher.runners.publisher?.tick();
    expect(kinds(await publisherSignals(world))).toEqual([]);
  });

  it('opens «credentials rejected» at the first refusal, and clears at the next accepted delivery', async () => {
    const world = await withPending();
    world.network.register(SUBSCRIBER_URL, unauthorized);
    expect(await publisherSignals(world)).toMatchObject({
      kind: 'unavailable',
      situations: [{ kind: 'credentials-rejected', towards: SUBSCRIBER }],
    });
    world.network.register(SUBSCRIBER_URL, world.subscriber.handleRequest);
    await untilDelivered(world);
    expect(kinds(await publisherSignals(world))).toEqual([]);
  });

  it('forgets «credentials rejected» towards an application it no longer delivers to', async () => {
    const world = await withPending();
    world.network.register(SUBSCRIBER_URL, unauthorized);
    expect(kinds(await publisherSignals(world))).toEqual(['credentials-rejected']);
    await world.publisher.publisher!.unsubscribe(world.subscriptionId());
    expect(kinds(await publisherSignals(world))).toEqual([]);
  });
});

describe('a subscription in initial copy, in its publisher', () => {
  async function inInitialCopy(): Promise<World> {
    const world = createWorld({ signals: true });
    await world.publisher.publisher!.subscribe(SUBSCRIBER, {
      types: BOTH,
      deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries`,
    });
    return world;
  }

  it('opens nothing before 24 hours', async () => {
    const world = await inInitialCopy();
    world.clock.advance(23 * HOUR);
    expect(kinds(await publisherSignals(world))).toEqual([]);
  });

  it('is stuck after 24 hours, and clears once it activates', async () => {
    const world = await inInitialCopy();
    world.clock.advance(24 * HOUR);
    expect(await publisherSignals(world)).toMatchObject({
      kind: 'unavailable',
      situations: [
        {
          kind: 'initial-copy-stuck',
          subscriptionId: world.subscriptionId(),
          subscriber: SUBSCRIBER,
        },
      ],
    });
    (await world.publisher.publisher!.activate(SUBSCRIBER, world.subscriptionId()))._unsafeUnwrap();
    expect(kinds(await publisherSignals(world))).toEqual([]);
  });
});

describe('the publisher refusing a caller', () => {
  it('opens nothing: refusing an application that is not authorized is the system working', async () => {
    const world = await settled();
    const refused = (
      await world.publisher.publisher!.subscribe(OUTSIDER, {
        types: BOTH,
        deliveryUrl: 'https://outsider.test/v1/deliveries',
      })
    )._unsafeUnwrap();
    expect(refused.isErr()).toBe(true);
    expect(kinds(await publisherSignals(world))).toEqual([]);
  });
});

describe("a subscription's inbox, in its subscriber", () => {
  async function withAnEvent(failWith: 'transient' | 'permanent'): Promise<World> {
    const world = await settled();
    world.copy.failWith = { kind: failWith, reason: 'the handler cannot' };
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.publisher.runners.publisher?.tick();
    return world;
  }

  it('opens nothing while processing retries for less than an hour', async () => {
    const world = await withAnEvent('transient');
    for (let minutes = 0; minutes < 55; minutes += 1)
      expect(kinds(await subscriberSignals(world))).toEqual([]);
  });

  it('is failing for an hour once processing has retried for an hour, and clears once it recovers', async () => {
    const world = await withAnEvent('transient');
    let last: Availability | undefined;
    for (let minutes = 0; minutes <= 65; minutes += 1) last = await subscriberSignals(world);
    expect(last).toMatchObject({
      kind: 'unavailable',
      situations: [
        { kind: 'failing-for-an-hour', queue: { kind: 'processing', publisher: PUBLISHER } },
      ],
    });
    world.copy.failWith = undefined;
    world.clock.advance(HOUR);
    await world.subscriber.runners.subscriber?.tick();
    expect(kinds(await subscriberSignals(world))).toEqual([]);
  });

  it('is stopped once a permanent failure outlived its retries, and clears once resumed and processed', async () => {
    const world = await withAnEvent('permanent');
    await world.subscriber.runners.subscriber?.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      world.clock.advance(wait);
      await world.subscriber.runners.subscriber?.tick();
    }
    expect(await subscriberSignals(world)).toMatchObject({
      kind: 'unavailable',
      situations: [{ kind: 'queue-stopped', queue: { kind: 'processing', publisher: PUBLISHER } }],
    });
    world.copy.failWith = undefined;
    const [local] = world.subscriberStore.subscriptions.values();
    expect((await world.subscriber.subscriber!.resume(local!.id))._unsafeUnwrap()).toBe('resumed');
    await world.subscriber.runners.subscriber?.tick();
    expect(world.copy.byId.has('ana')).toBe(true);
    expect(kinds(await subscriberSignals(world))).toEqual([]);
  });
});

describe('subscribing at start, in the subscriber', () => {
  it('opens «subscription refused» at the first refusal, and clears once it is accepted', async () => {
    const allowList: Record<string, readonly string[]> = {};
    const world = createWorld({ signals: true, allowList });
    expect(await subscriberSignals(world)).toMatchObject({
      kind: 'unavailable',
      situations: [{ kind: 'subscription-refused', publisher: PUBLISHER }],
    });
    allowList[SUBSCRIBER] = BOTH;
    world.clock.advance(HOUR);
    await world.subscriber.runners.subscriber?.tick();
    expect(kinds(await subscriberSignals(world))).toEqual([]);
  });

  it('opens «credentials rejected» when they are refused, and clears once subscribing works', async () => {
    const world = createWorld({ signals: true });
    world.network.register(PUBLISHER_URL, unauthorized);
    expect(await subscriberSignals(world)).toMatchObject({
      kind: 'unavailable',
      situations: [{ kind: 'credentials-rejected', towards: PUBLISHER }],
    });
    world.network.register(PUBLISHER_URL, world.publisher.handleRequest);
    world.clock.advance(HOUR);
    await world.subscriber.runners.subscriber?.tick();
    expect(kinds(await subscriberSignals(world))).toEqual([]);
  });

  it('opens nothing while the publisher does not answer for less than an hour, and is failing for an hour after', async () => {
    const world = createWorld({ signals: true });
    world.network.takeDown(PUBLISHER_URL);
    for (let minutes = 0; minutes < 55; minutes += 1)
      expect(kinds(await subscriberSignals(world))).toEqual([]);
    let last: Availability | undefined;
    for (let minutes = 55; minutes <= 65; minutes += 1) last = await subscriberSignals(world);
    expect(last).toMatchObject({
      kind: 'unavailable',
      situations: [
        { kind: 'failing-for-an-hour', queue: { kind: 'subscribing', publisher: PUBLISHER } },
      ],
    });
    world.network.bringUp(PUBLISHER_URL);
    world.clock.advance(HOUR);
    await world.subscriber.runners.subscriber?.tick();
    expect(kinds(await subscriberSignals(world))).toEqual([]);
  });
});

describe('when the signal cannot be given', () => {
  it('reports a refusal at once, once per streak, and goes on running', async () => {
    const world = await settled();
    world.subscriberSignals.answer = { kind: 'refused', status: 404, message: 'no such heartbeat' };
    await subscriberSignals(world);
    await subscriberSignals(world);
    expect(world.subscriberReporter.kinds()).toEqual(['availability-signal-failing']);
    expect(world.subscriberReporter.reported[0]).toMatchObject({
      lastError: 'refused with 404: no such heartbeat',
    });
  });

  it('reports not answering only once it has lasted an hour, once', async () => {
    const world = await settled();
    world.subscriberSignals.answer = { kind: 'unreachable', message: 'fetch failed' };
    for (let minutes = 0; minutes < 59; minutes += 1) await subscriberSignals(world);
    expect(world.subscriberReporter.reported).toEqual([]);
    for (let minutes = 59; minutes < 70; minutes += 1) await subscriberSignals(world);
    expect(world.subscriberReporter.kinds()).toEqual(['availability-signal-failing']);
  });

  it('starts a new streak once a signal is given again', async () => {
    const world = await settled();
    world.subscriberSignals.answer = { kind: 'refused', status: 404, message: 'no such heartbeat' };
    await subscriberSignals(world);
    world.subscriberSignals.answer = 'takes it';
    await subscriberSignals(world);
    world.subscriberSignals.answer = { kind: 'refused', status: 404, message: 'no such heartbeat' };
    await subscriberSignals(world);
    expect(world.subscriberReporter.kinds()).toEqual([
      'availability-signal-failing',
      'availability-signal-failing',
    ]);
  });

  it('fails like one that does not answer when the signal throws, and the runner goes on', async () => {
    const world = await settled();
    world.subscriberSignals.signal = function signalWithADefect() {
      throw new Error('a defect in the signal');
    };
    world.clock.advance(MINUTE);
    const pass = await world.subscriber.runners.subscriber?.tick();
    expect(pass?.isOk()).toBe(true);
  });
});

describe('the command line', () => {
  it('opens a test alert, which the running instance closes at its next signal', async () => {
    const world = await settled();
    const before = world.subscriberSignals.given.length;
    const outcome = await world.subscriber.commandLine(['test-alert']);
    expect(outcome.exitCode).toBe(0);
    expect(world.subscriberSignals.given.slice(before).map(kinds)).toEqual([['test-alert']]);
    await subscriberSignals(world);
    expect(world.subscriberSignals.given.slice(before).map(kinds)).toEqual([['test-alert'], []]);
  });

  it('never closes from the command line an alert only the running instance knows about', async () => {
    // The running instance sees the subscription refused; the command line, another process,
    // would not. It signals only the test situation, and the running instance keeps the alert
    // open at its next signal.
    const allowList: Record<string, readonly string[]> = {};
    const world = createWorld({ signals: true, allowList });
    expect(kinds(await subscriberSignals(world))).toEqual(['subscription-refused']);
    const before = world.subscriberSignals.given.length;
    await world.subscriber.commandLine(['test-alert']);
    await subscriberSignals(world);
    expect(world.subscriberSignals.given.slice(before).map(kinds)).toEqual([
      ['test-alert'],
      ['subscription-refused'],
    ]);
  });

  it('fails when no signal is configured', async () => {
    const world = createWorld();
    const outcome = await world.subscriber.commandLine(['test-alert']);
    expect(outcome).toEqual({
      exitCode: 1,
      output: 'no availability signal is configured in this application',
    });
  });

  it('fails, saying where, when the signal is refused', async () => {
    const world = await settled();
    world.subscriberSignals.answer = { kind: 'refused', status: 404, message: 'no such heartbeat' };
    const outcome = await world.subscriber.commandLine(['test-alert']);
    expect(outcome).toEqual({
      exitCode: 1,
      output: 'the availability signal failed: refused with 404: no such heartbeat',
    });
  });
});

describe('a pass that lasts longer than a minute', () => {
  it('signals while it goes on, each time it checks the lease, so a long initial copy does not silence it', async () => {
    const world = createWorld({ signals: true });
    await world.savePeople(
      ...Array.from({ length: 450 }, (_, index) => ({ id: `p${index}`, name: `P${index}` })),
    );
    // Each page of the initial copy takes four minutes: the pass lasts much longer than one.
    world.people.beforeEachPage = function slowPage() {
      world.clock.advance(4 * MINUTE);
    };
    await world.subscriber.runners.subscriber?.tick();
    expect(world.copy.byId.size).toBe(450);
    expect(world.subscriberSignals.given.length).toBeGreaterThanOrEqual(4);
  });
});

describe('when the database does not answer', () => {
  it('signals nothing while it lasts: past the grace, the heartbeat alerts by itself', async () => {
    const world = await settled();
    const before = world.subscriberSignals.given.length;
    world.subscriberStore.outage.start();
    for (let minutes = 0; minutes < 5; minutes += 1) {
      world.clock.advance(MINUTE);
      await world.subscriber.runners.subscriber?.tick();
    }
    expect(world.subscriberSignals.given.length).toBe(before);
    world.subscriberStore.outage.end();
    world.clock.advance(MINUTE);
    await world.subscriber.runners.subscriber?.tick();
    expect(kinds(world.subscriberSignals.last())).toEqual([]);
  });
});

describe('an application that publishes and subscribes', () => {
  it('hands back the lease it took when it cannot take the next one', async () => {
    const leases = new MemoryLeaseStore();
    const clock = new ManualClock();
    const until = new Date(clock.now().getTime() + 30_000);
    // Another instance holds the subscriber's lease; the publisher's is free.
    (
      await leases.acquire('event-exchange-subscriber', 'other', until, clock.now())
    )._unsafeUnwrap();
    const runner = createRunner({
      leases,
      reporter: new RecordingReporter(),
      clock,
      role: 'publisher',
      leaseNames: ['event-exchange-publisher', 'event-exchange-subscriber'],
      holder: 'new',
      steps: [],
    });
    expect((await runner.tick())._unsafeUnwrap()).toBe(false);
    // It took the publisher's lease, missed the subscriber's, and handed the first one back.
    expect(
      (
        await leases.acquire('event-exchange-publisher', 'other', until, clock.now())
      )._unsafeUnwrap(),
    ).toBe(true);
  });

  it('runs both runners in one instance, so one instance signals what both see', async () => {
    const leases = new MemoryLeaseStore();
    const clock = new ManualClock();
    const reporter = new RecordingReporter();
    const ran: string[] = [];
    function instance(name: string) {
      const shared = {
        leases,
        reporter,
        clock,
        leaseNames: ['event-exchange-publisher', 'event-exchange-subscriber'],
        holder: name,
      };
      return {
        publisher: createRunner({
          ...shared,
          role: 'publisher',
          steps: [
            function deliver() {
              ran.push(`${name} publisher`);
              return okNothing();
            },
          ],
        }),
        subscriber: createRunner({
          ...shared,
          role: 'subscriber',
          steps: [
            function process() {
              ran.push(`${name} subscriber`);
              return okNothing();
            },
          ],
        }),
      };
    }
    const first = instance('first');
    const second = instance('second');
    await second.subscriber.tick();
    await first.publisher.tick();
    await first.subscriber.tick();
    await second.publisher.tick();
    expect(ran).toEqual(['second subscriber', 'second publisher']);
  });

  it('waits for an instance that holds one of the leases, without taking the other', async () => {
    const leases = new MemoryLeaseStore();
    const clock = new ManualClock();
    // A version that only published still holds the publisher's lease.
    (
      await leases.acquire(
        'event-exchange-publisher',
        'old',
        new Date(clock.now().getTime() + 30_000),
        clock.now(),
      )
    )._unsafeUnwrap();
    const ran: string[] = [];
    const runner = createRunner({
      leases,
      reporter: new RecordingReporter(),
      clock,
      role: 'subscriber',
      leaseNames: ['event-exchange-publisher', 'event-exchange-subscriber'],
      holder: 'new',
      steps: [
        function process() {
          ran.push('new');
          return okNothing();
        },
      ],
    });
    expect((await runner.tick())._unsafeUnwrap()).toBe(false);
    expect(ran).toEqual([]);
    // The old one could still take the subscriber's lease: the new one did not keep it.
    expect(
      (
        await leases.acquire(
          'event-exchange-subscriber',
          'old',
          new Date(clock.now().getTime() + 30_000),
          clock.now(),
        )
      )._unsafeUnwrap(),
    ).toBe(true);
  });
});

function okNothing() {
  return okAsync(undefined);
}
