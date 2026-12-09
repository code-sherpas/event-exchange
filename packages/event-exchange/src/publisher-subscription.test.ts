import { describe, expect, it } from 'vitest';
import type { PublisherSubscription } from './subscriptions.js';
import { PERMANENT_WAITS_MS } from './subscriptions.js';
import {
  OUTSIDER,
  PERSON_CHANGED,
  PERSON_DELETED,
  PUBLISHER,
  SUBSCRIBER,
  SUBSCRIBER_URL,
  createWorld,
  type World,
} from './__tests__/world.js';

/*
 * The subscription as its publisher keeps it: one test per cell of the table in
 * docs/state-model.md («Suscripción (en el publicador)»).
 */

const BOTH = [PERSON_CHANGED, PERSON_DELETED];
const DELIVERY_URL = `${SUBSCRIBER_URL}/v1/deliveries`;
const HOUR = 60 * 60 * 1000;

type State = 'none' | 'initial-copy' | 'active' | 'stopped';

function own(world: World) {
  const publisher = world.publisher.publisher;
  if (publisher === undefined) throw new Error('no publisher');
  return publisher;
}

async function subscribe(world: World, types: readonly string[] = BOTH) {
  return (
    await own(world).subscribe(SUBSCRIBER, { types, deliveryUrl: DELIVERY_URL })
  )._unsafeUnwrap();
}

/** Puts the subscription in `state`, the way the protocol gets it there. */
async function arrange(state: State): Promise<World> {
  const world = createWorld();
  if (state === 'none') return world;
  await subscribe(world);
  if (state === 'initial-copy') return world;
  (await own(world).activate(SUBSCRIBER, world.subscriptionId()))._unsafeUnwrap();
  if (state === 'active') return world;
  // Stopped is reached through permanent failures; the test that does it is below.
  const subscription = stored(world);
  world.publisherStore.subscriptions.set(subscription.id, {
    ...subscription,
    revision: subscription.revision + 1,
    status: { kind: 'stopped', stoppedAt: world.clock.now(), lastError: 'refused' },
  });
  return world;
}

function stored(world: World): PublisherSubscription {
  const subscription = world.publisherStore.subscriptions.get(world.subscriptionId());
  if (subscription === undefined) throw new Error('no subscription');
  return subscription;
}

function stateOf(world: World): string {
  return world.publisherStore.subscriptions.size === 0 ? 'none' : stored(world).status.kind;
}

describe('subscribing with the same types', () => {
  it('creates the subscription in initial copy, registered at the current position, when there is none', async () => {
    const world = await arrange('none');
    await world.savePeople({ id: 'ana', name: 'Ana' });
    const outcome = await subscribe(world);
    expect(outcome._unsafeUnwrap()).toMatchObject({ created: true, state: 'initial-copy' });
    expect(stored(world)).toMatchObject({ registeredAtPosition: 1, acceptedUpTo: 1 });
  });

  it.each(['initial-copy', 'active', 'stopped'] as const)(
    'changes nothing in %s',
    async (state) => {
      const world = await arrange(state);
      const before = stored(world);
      const outcome = await subscribe(world);
      expect(outcome._unsafeUnwrap()).toEqual({ created: false, id: before.id, state });
      expect(stored(world)).toEqual(before);
    },
  );
});

describe('subscribing with other types', () => {
  it('creates the subscription when there is none', async () => {
    const world = await arrange('none');
    expect((await subscribe(world, [PERSON_CHANGED]))._unsafeUnwrap().created).toBe(true);
  });

  it.each(['initial-copy', 'active', 'stopped'] as const)(
    'is refused in %s, naming the types it has',
    async (state) => {
      const world = await arrange(state);
      const before = stored(world);
      const outcome = await subscribe(world, [PERSON_CHANGED]);
      expect(outcome._unsafeUnwrapErr()).toEqual({
        kind: 'different-types',
        existing: [...BOTH].sort(),
      });
      expect(stored(world)).toEqual(before);
    },
  );
});

describe('asking for the initial copy', () => {
  it('serves a page in initial copy', async () => {
    const world = await arrange('initial-copy');
    await world.savePeople({ id: 'ana', name: 'Ana' });
    const page = await own(world).dumpPage(SUBSCRIBER, {
      subscriptionId: world.subscriptionId(),
      type: PERSON_CHANGED,
      cursor: null,
      limit: 10,
    });
    expect(page._unsafeUnwrap()._unsafeUnwrap()).toEqual({
      items: [{ subject: 'ana', subjectVersion: 1, data: { id: 'ana', name: 'Ana' } }],
      nextCursor: null,
    });
  });

  it('is refused when the subscription does not exist', async () => {
    const world = await arrange('none');
    const page = await own(world).dumpPage(SUBSCRIBER, {
      subscriptionId: '6f1c2b9a-8e4d-4f30-92ab-45cd00000000',
      type: PERSON_CHANGED,
      cursor: null,
      limit: 10,
    });
    expect(page._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'subscription-not-found' });
  });

  it.each(['active', 'stopped'] as const)('is refused in %s', async (state) => {
    const world = await arrange(state);
    const page = await own(world).dumpPage(SUBSCRIBER, {
      subscriptionId: world.subscriptionId(),
      type: PERSON_CHANGED,
      cursor: null,
      limit: 10,
    });
    expect(page._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'not-in-initial-copy' });
  });
});

describe('asking for the initial copy when an item of the dump is not valid', () => {
  /*
   * The defect is the publisher's: its data or its dump. It reports it at once, once for each
   * request of a page that fails on it, with the aggregate named and its content left out; the
   * subscriber is still refused, and asks again until the item is fixed.
   */
  function askForTheFirstPage(world: World) {
    return own(world).dumpPage(SUBSCRIBER, {
      subscriptionId: world.subscriptionId(),
      type: PERSON_CHANGED,
      cursor: null,
      limit: 10,
    });
  }

  it.each([
    [
      'with no subject',
      { person: { id: '', name: 'Ana' }, version: 1 },
      { kind: 'no-subject' },
      'empty subject',
    ],
    [
      'with no positive version',
      { person: { id: 'ana', name: 'Ana' }, version: 0 },
      { kind: 'no-positive-version', subject: 'ana' },
      'subject ana has no positive version',
    ],
    [
      'whose data does not satisfy its schema',
      { person: { id: 'ana', name: ['Ana Secret'] }, version: 3 },
      { kind: 'does-not-satisfy-schema', subject: 'ana', subjectVersion: 3 },
      expect.stringMatching(/^subject ana: name: /),
    ],
  ])(
    'refuses the page and reports an item %s once, naming it without its content',
    async (_, corrupted, item, problem) => {
      const world = await arrange('initial-copy');
      world.people.corrupt(corrupted);
      const before = stored(world);

      const page = await askForTheFirstPage(world);

      expect(page._unsafeUnwrapErr()).toEqual({
        kind: 'invalid-dump-item',
        type: PERSON_CHANGED,
        item,
        problem,
      });
      expect(world.publisherReporter.reported).toEqual([
        {
          kind: 'invalid-dump-item',
          subscriptionId: before.id,
          subscriber: SUBSCRIBER,
          type: PERSON_CHANGED,
          item,
        },
      ]);
      expect(JSON.stringify(world.publisherReporter.reported)).not.toContain('Secret');
      expect(stored(world)).toEqual(before);
    },
  );

  it('reports once for a page with more than one item that is not valid', async () => {
    const world = await arrange('initial-copy');
    world.people.corrupt({ person: { id: 'ana', name: 1 }, version: 1 });
    world.people.corrupt({ person: { id: 'bea', name: 2 }, version: 1 });
    await askForTheFirstPage(world);
    expect(world.publisherReporter.kinds()).toEqual(['invalid-dump-item']);
  });

  it('reports again each time the subscriber asks for that page again', async () => {
    const world = await arrange('initial-copy');
    world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
    await askForTheFirstPage(world);
    await askForTheFirstPage(world);
    expect(world.publisherReporter.kinds()).toEqual(['invalid-dump-item', 'invalid-dump-item']);
  });

  it('reports nothing, and serves the page, once the item is fixed', async () => {
    const world = await arrange('initial-copy');
    world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
    await askForTheFirstPage(world);
    await world.savePeople({ id: 'ana', name: 'Ana' });
    const page = await askForTheFirstPage(world);
    expect(page._unsafeUnwrap()._unsafeUnwrap().items).toEqual([
      { subject: 'ana', subjectVersion: 2, data: { id: 'ana', name: 'Ana' } },
    ]);
    expect(world.publisherReporter.kinds()).toEqual(['invalid-dump-item']);
  });

  it('reports nothing when the dump cannot be read: that is retried, not a defect of an item', async () => {
    const world = await arrange('initial-copy');
    world.people.readFails = true;
    const page = await askForTheFirstPage(world);
    expect(page._unsafeUnwrapErr()).toMatchObject({ kind: 'dump-read-failure' });
    expect(world.publisherReporter.reported).toEqual([]);
  });

  it.each([
    [
      'when the subscription does not exist',
      { subscriptionId: '6f1c2b9a-8e4d-4f30-92ab-45cd00000000' },
      { kind: 'subscription-not-found' },
    ],
    [
      'for a type outside the subscription',
      { type: 'person.renamed.v1' },
      { kind: 'type-not-in-subscription', type: 'person.renamed.v1' },
    ],
    [
      'for a limit outside 1 to 500',
      { limit: 501 },
      { kind: 'invalid-request', problem: 'the limit is not between 1 and 500' },
    ],
  ])(
    'reports nothing %s: the page is refused before the dump is read',
    async (_, asked, refusal) => {
      const world = await arrange('initial-copy');
      world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
      const page = await own(world).dumpPage(SUBSCRIBER, {
        subscriptionId: world.subscriptionId(),
        type: PERSON_CHANGED,
        cursor: null,
        limit: 10,
        ...asked,
      });
      expect(page._unsafeUnwrap()._unsafeUnwrapErr()).toEqual(refusal);
      expect(world.publisherReporter.reported).toEqual([]);
    },
  );

  it('reports nothing to a subscriber taken off the list: it is refused before the dump is read', async () => {
    const world = await arrange('initial-copy');
    const subscription = stored(world);
    // It holds a type the publisher's list does not give it, as once the list is narrowed.
    world.publisherStore.subscriptions.set(subscription.id, {
      ...subscription,
      types: [PERSON_CHANGED, PERSON_DELETED, 'person.renamed.v1'],
    });
    world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
    const page = await askForTheFirstPage(world);
    expect(page._unsafeUnwrap()._unsafeUnwrapErr()).toMatchObject({ kind: 'not-authorized' });
    expect(world.publisherReporter.reported).toEqual([]);
  });

  it('reports nothing when the database does not answer: the subscriber retries', async () => {
    const world = await arrange('initial-copy');
    world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
    world.publisherStore.outage.start();
    const page = await askForTheFirstPage(world);
    expect(page._unsafeUnwrapErr()).toMatchObject({ kind: 'store-failure' });
    expect(world.publisherReporter.reported).toEqual([]);
  });

  it.each(['active', 'stopped'] as const)(
    'reports nothing in %s: the page is refused before the dump is read',
    async (state) => {
      const world = await arrange(state);
      world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
      const page = await askForTheFirstPage(world);
      expect(page._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'not-in-initial-copy' });
      expect(world.publisherReporter.reported).toEqual([]);
    },
  );

  it('reports nothing to another application asking for the page: it is refused before the dump is read', async () => {
    const world = await arrange('initial-copy');
    world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
    const page = await own(world).dumpPage(OUTSIDER, {
      subscriptionId: world.subscriptionId(),
      type: PERSON_CHANGED,
      cursor: null,
      limit: 10,
    });
    expect(page._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'not-your-subscription' });
    expect(world.publisherReporter.reported).toEqual([]);
  });

  it('keeps the subscriber in initial copy, with nothing copied, until the item is fixed', async () => {
    const world = createWorld();
    world.people.corrupt({ person: { id: 'ana', name: 42 }, version: 1 });
    await world.pass();

    expect(stateOf(world)).toBe('initial-copy');
    expect(world.copy.byId.size).toBe(0);
    expect(world.publisherReporter.kinds()).toEqual(['invalid-dump-item']);
    // The subscriber is told, and retries; the defect is not its own, so it reports nothing.
    expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)).toMatchObject({
      kind: 'pending',
      lastError: expect.stringContaining('invalid-dump-item'),
    });
    expect(world.subscriberReporter.reported).toEqual([]);

    await world.savePeople({ id: 'ana', name: 'Ana' });
    world.clock.advance(HOUR);
    await world.settle();
    expect(stateOf(world)).toBe('active');
    expect(world.copy.byId.get('ana')).toEqual({ person: { id: 'ana', name: 'Ana' }, version: 2 });
    expect(world.publisherReporter.kinds()).toEqual(['invalid-dump-item']);
  });
});

describe('activating', () => {
  it('is refused when the subscription does not exist', async () => {
    const world = await arrange('none');
    const outcome = await own(world).activate(SUBSCRIBER, '6f1c2b9a-8e4d-4f30-92ab-45cd00000000');
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'subscription-not-found' });
  });

  it('moves initial copy to active', async () => {
    const world = await arrange('initial-copy');
    (await own(world).activate(SUBSCRIBER, world.subscriptionId()))._unsafeUnwrap()._unsafeUnwrap();
    expect(stored(world).status).toEqual({ kind: 'active', health: { kind: 'healthy' } });
  });

  it('changes nothing when already active', async () => {
    const world = await arrange('active');
    const before = stored(world);
    expect((await own(world).activate(SUBSCRIBER, before.id))._unsafeUnwrap().isOk()).toBe(true);
    expect(stored(world)).toEqual(before);
  });

  it('is refused when stopped', async () => {
    const world = await arrange('stopped');
    const outcome = await own(world).activate(SUBSCRIBER, world.subscriptionId());
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'subscription-stopped' });
    expect(stateOf(world)).toBe('stopped');
  });
});

describe('an event is recorded', () => {
  it('stays pending and is not delivered in initial copy', async () => {
    const world = await arrange('initial-copy');
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.publisher.runners.publisher?.tick();
    expect(world.network.requests.filter((request) => request.url.endsWith('/deliveries'))).toEqual(
      [],
    );
    expect((await own(world).status())._unsafeUnwrap()[0]?.pending).toBe(1);
  });

  it('is delivered in order when active', async () => {
    const world = createWorld();
    await world.settle();
    await world.savePeople({ id: 'ana', name: 'Ana' }, { id: 'bea', name: 'Bea' });
    await world.settle();
    expect(stored(world).acceptedUpTo).toBe(2);
    expect(world.copy.applied.map(({ subject }) => subject)).toEqual(['ana', 'bea']);
  });

  it('stays pending and is not delivered when stopped', async () => {
    const world = await arrange('stopped');
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.publisher.runners.publisher?.tick();
    expect(world.network.requests.filter((request) => request.url.endsWith('/deliveries'))).toEqual(
      [],
    );
    expect(stored(world).acceptedUpTo).toBe(0);
  });
});

describe('delivering to an active subscription', () => {
  async function activeWithPending(): Promise<World> {
    const world = createWorld();
    await world.settle();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    return world;
  }

  it('moves the accepted mark and goes on to the next batch when it is accepted', async () => {
    const world = await activeWithPending();
    await world.publisher.runners.publisher?.tick();
    expect(stored(world).acceptedUpTo).toBe(1);
    expect(stored(world).status).toEqual({ kind: 'active', health: { kind: 'healthy' } });
  });

  it('retries a transient failure with a growing wait, and recovers without reporting', async () => {
    const world = await activeWithPending();
    world.network.takeDown(SUBSCRIBER_URL);
    await world.publisher.runners.publisher?.tick();
    const first = stored(world).status;
    expect(first).toMatchObject({
      kind: 'active',
      health: { kind: 'retrying', transientFailures: 1 },
    });
    world.clock.advance(1000);
    await world.publisher.runners.publisher?.tick();
    expect(stored(world).status).toMatchObject({ health: { transientFailures: 2 } });
    // Not due yet: nothing is sent.
    const sent = world.network.requests.length;
    await world.publisher.runners.publisher?.tick();
    expect(world.network.requests.length).toBe(sent);
    world.network.bringUp(SUBSCRIBER_URL);
    world.clock.advance(2000);
    await world.publisher.runners.publisher?.tick();
    expect(stored(world)).toMatchObject({
      acceptedUpTo: 1,
      status: { kind: 'active', health: { kind: 'healthy' } },
    });
    expect(world.publisherReporter.reported).toEqual([]);
  });

  it('stops after five retries of a permanent failure, in about thirty minutes, and reports it', async () => {
    const world = await activeWithPending();
    // The subscriber lost its copy of the subscription: every delivery is refused.
    world.subscriberStore.subscriptions.clear();
    await world.publisher.runners.publisher?.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      expect(stateOf(world)).toBe('active');
      world.clock.advance(wait);
      await world.publisher.runners.publisher?.tick();
    }
    expect(PERMANENT_WAITS_MS.reduce((total, wait) => total + wait, 0)).toBe(30 * 60 * 1000);
    expect(stored(world).status).toMatchObject({ kind: 'stopped' });
    expect(world.publisherReporter.kinds()).toEqual(['delivery-stopped']);
    // Only that queue stops, and nothing is skipped: the event is still pending.
    expect(stored(world).acceptedUpTo).toBe(0);
  });

  it('reports once when it has failed for an hour, and goes on retrying', async () => {
    const world = await activeWithPending();
    world.network.takeDown(SUBSCRIBER_URL);
    for (let minutes = 0; minutes <= 70; minutes += 5) {
      await world.publisher.runners.publisher?.tick();
      world.clock.advance(5 * 60 * 1000);
    }
    expect(world.publisherReporter.kinds()).toEqual(['delivery-failing-for-an-hour']);
    expect(stateOf(world)).toBe('active');
  });
});

describe('time passing', () => {
  it('reports a subscription that is still in initial copy after 24 hours, once', async () => {
    const world = await arrange('initial-copy');
    world.clock.advance(24 * HOUR);
    await world.publisher.runners.publisher?.tick();
    await world.publisher.runners.publisher?.tick();
    expect(world.publisherReporter.kinds()).toEqual(['initial-copy-stuck']);
    expect(stateOf(world)).toBe('initial-copy');
  });

  it('reports nothing for an active subscription with nothing to deliver', async () => {
    const world = await arrange('active');
    world.clock.advance(48 * HOUR);
    await world.publisher.runners.publisher?.tick();
    expect(world.publisherReporter.reported).toEqual([]);
  });
});

describe('resuming', () => {
  it.each(['none', 'initial-copy', 'active'] as const)('is refused in %s', async (state) => {
    const world = await arrange(state);
    const id = state === 'none' ? '6f1c2b9a-8e4d-4f30-92ab-45cd00000000' : world.subscriptionId();
    const outcome = (await own(world).resume(id))._unsafeUnwrap();
    expect(outcome).toBe(state === 'none' ? 'not-found' : 'not-stopped');
    expect(stateOf(world)).toBe(state);
  });

  it('moves stopped to active and retries at once', async () => {
    const world = await arrange('stopped');
    await world.savePeople({ id: 'ana', name: 'Ana' });
    expect((await own(world).resume(world.subscriptionId()))._unsafeUnwrap()).toBe('resumed');
    await world.publisher.runners.publisher?.tick();
    await world.subscriber.runners.subscriber?.tick();
    expect(stored(world).acceptedUpTo).toBe(1);
  });
});

describe('unsubscribing', () => {
  it('has no effect when the subscription does not exist', async () => {
    const world = await arrange('none');
    expect(
      (await own(world).unsubscribe('6f1c2b9a-8e4d-4f30-92ab-45cd00000000'))._unsafeUnwrap(),
    ).toBe('not-found');
  });

  it.each(['initial-copy', 'active', 'stopped'] as const)(
    'deletes it with what it had pending in %s',
    async (state) => {
      const world = await arrange(state);
      await world.savePeople({ id: 'ana', name: 'Ana' });
      expect((await own(world).unsubscribe(world.subscriptionId()))._unsafeUnwrap()).toBe(
        'deleted',
      );
      expect(stateOf(world)).toBe('none');
      // Its pending events no longer hold anything back from the retention.
      world.clock.advance(31 * 24 * HOUR);
      expect((await own(world).deleteDeliveredEvents())._unsafeUnwrap()).toBe(1);
    },
  );
});

describe('who may subscribe', () => {
  it('refuses an application that is not on the list', async () => {
    const world = createWorld({ allowList: {} });
    const outcome = await own(world).subscribe(SUBSCRIBER, {
      types: BOTH,
      deliveryUrl: DELIVERY_URL,
    });
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({
      kind: 'not-authorized',
      types: BOTH,
    });
    expect(world.publisherStore.subscriptions.size).toBe(0);
  });

  it('refuses a type the list does not give it', async () => {
    const world = createWorld({ allowList: { [SUBSCRIBER]: [PERSON_CHANGED] } });
    const outcome = await own(world).subscribe(SUBSCRIBER, {
      types: BOTH,
      deliveryUrl: DELIVERY_URL,
    });
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({
      kind: 'not-authorized',
      types: [PERSON_DELETED],
    });
  });

  it('refuses a type that is not published', async () => {
    const world = createWorld();
    const outcome = await own(world).subscribe(SUBSCRIBER, {
      types: ['person.renamed.v1'],
      deliveryUrl: DELIVERY_URL,
    });
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({
      kind: 'unknown-type',
      types: ['person.renamed.v1'],
    });
  });

  it('refuses another application access to a subscription that is not its own', async () => {
    const world = await arrange('initial-copy');
    const id = world.subscriptionId();
    const publisher = own(world);
    for (const outcome of [
      await publisher.dumpPage('outsider-worker', {
        subscriptionId: id,
        type: PERSON_CHANGED,
        cursor: null,
        limit: 1,
      }),
      await publisher.activate('outsider-worker', id),
      await publisher.unsubscribeFor('outsider-worker', id),
    ])
      expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'not-your-subscription' });
    expect(stateOf(world)).toBe('initial-copy');
  });
});

describe('the subscriber is taken off the allow list (David, 2026-12-09)', () => {
  function delisted(world: World, allowList: Record<string, readonly string[]>) {
    delete allowList[SUBSCRIBER];
    return world;
  }

  async function arrangeOnList(state: 'initial-copy' | 'active' | 'stopped') {
    const allowList: Record<string, readonly string[]> = { [SUBSCRIBER]: BOTH };
    const world = createWorld({ allowList });
    await own(world).subscribe(SUBSCRIBER, { types: BOTH, deliveryUrl: DELIVERY_URL });
    if (state !== 'initial-copy') await own(world).activate(SUBSCRIBER, world.subscriptionId());
    if (state === 'stopped') {
      const subscription = stored(world);
      world.publisherStore.subscriptions.set(subscription.id, {
        ...subscription,
        revision: subscription.revision + 1,
        status: { kind: 'stopped', stoppedAt: world.clock.now(), lastError: 'refused' },
      });
    }
    return { world, allowList };
  }

  it('stops an active subscription at the next pass, delivers nothing, and reports it', async () => {
    const { world, allowList } = await arrangeOnList('active');
    await world.savePeople({ id: 'ana', name: 'Ana' });
    delisted(world, allowList);
    await world.publisher.runners.publisher?.tick();
    expect(stored(world).status).toMatchObject({
      kind: 'stopped',
      lastError: expect.stringContaining('no longer authorized'),
    });
    expect(world.network.requests.filter((request) => request.url.endsWith('/deliveries'))).toEqual(
      [],
    );
    expect(world.publisherReporter.reported).toEqual([
      expect.objectContaining({ kind: 'subscriber-no-longer-authorized', types: BOTH }),
    ]);
  });

  it('refuses the initial copy and the activation, and leaves it in initial copy', async () => {
    const { world, allowList } = await arrangeOnList('initial-copy');
    delisted(world, allowList);
    const id = world.subscriptionId();
    const page = await own(world).dumpPage(SUBSCRIBER, {
      subscriptionId: id,
      type: PERSON_CHANGED,
      cursor: null,
      limit: 10,
    });
    expect(page._unsafeUnwrap()._unsafeUnwrapErr()).toMatchObject({ kind: 'not-authorized' });
    const activated = await own(world).activate(SUBSCRIBER, id);
    expect(activated._unsafeUnwrap()._unsafeUnwrapErr()).toMatchObject({ kind: 'not-authorized' });
    expect(stateOf(world)).toBe('initial-copy');
  });

  it('keeps a stopped subscription stopped, and refuses to resume it while it is off the list', async () => {
    const { world, allowList } = await arrangeOnList('stopped');
    delisted(world, allowList);
    await world.publisher.runners.publisher?.tick();
    expect((await own(world).resume(world.subscriptionId()))._unsafeUnwrap()).toBe(
      'not-authorized',
    );
    expect(stateOf(world)).toBe('stopped');
    expect(world.publisherReporter.reported).toEqual([]);
  });

  it('is resumed by hand once it is back on the list, and catches up without skipping anything', async () => {
    const allowList: Record<string, readonly string[]> = { [SUBSCRIBER]: BOTH };
    const world = createWorld({ allowList });
    await world.settle();
    delete allowList[SUBSCRIBER];
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    expect(world.copy.byId.size).toBe(0);
    allowList[SUBSCRIBER] = BOTH;
    await world.settle();
    expect(stateOf(world)).toBe('stopped');
    expect((await own(world).resume(world.subscriptionId()))._unsafeUnwrap()).toBe('resumed');
    await world.settle();
    expect(world.copy.byId.has('ana')).toBe(true);
  });
});
