import { describe, expect, it } from 'vitest';
import { createSubscriber } from './subscriber.js';
import {
  MemorySubscriberStore,
  RecordingReporter,
  type MemoryTransaction,
} from './testing/index.js';
import {
  PERSON_CHANGED,
  PERSON_DELETED,
  PUBLISHER,
  SUBSCRIBER,
  SUBSCRIBER_URL,
  createWorld,
  type World,
} from './__tests__/world.js';

/*
 * «A declared subscription, in its subscriber, at start» in docs/state-model.md: what the
 * subscriber does with each answer of the publisher, when its declaration takes the
 * initial copy and when it only reacts (`initialCopy: false`). One test per cell.
 */

function dumpsRead(world: World): number {
  return world.network.requests.filter((request) => request.url.includes('/dump')).length;
}

function publisherSubscription(world: World) {
  const [only] = world.publisherStore.subscriptions.values();
  if (only === undefined) throw new Error('no subscription at the publisher');
  return only;
}

function localSubscriptionIds(world: World): readonly string[] {
  return [...world.subscriberStore.subscriptions.keys()];
}

function appliedSubjects(world: World): readonly string[] {
  return world.copy.applied.map(({ subject, version }) => `${subject}@${version}`);
}

/** The publisher registers the subscription, as the subscriber's first call would. */
async function registerAtPublisher(world: World): Promise<string> {
  const publisher = world.publisher.publisher;
  if (publisher === undefined) throw new Error('no publisher');
  const subscribed = await publisher.subscribe(SUBSCRIBER, {
    types: [PERSON_CHANGED, PERSON_DELETED],
    deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries`,
  });
  return subscribed._unsafeUnwrap()._unsafeUnwrap().id;
}

/** The subscriber stored it too, and then stopped before activating. */
function storeLocally(world: World, id: string): void {
  world.subscriberStore.replaceSubscription({
    id,
    publisher: PUBLISHER,
    types: [PERSON_CHANGED, PERSON_DELETED],
    lastReceivedPosition: 0,
    revision: 1,
    processing: { kind: 'running', health: { kind: 'healthy' } },
  });
}

describe('the publisher creates the subscription', () => {
  it('takes the initial copy, then activates, when the declaration takes one', async () => {
    const world = createWorld({ initialCopy: true });
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    expect(dumpsRead(world)).toBeGreaterThan(0);
    expect(publisherSubscription(world).status.kind).toBe('active');
    expect(appliedSubjects(world)).toEqual(['ana@1']);
  });

  it('activates without reading the initial copy, when the declaration only reacts', async () => {
    const world = createWorld({ initialCopy: false });
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    expect(dumpsRead(world)).toBe(0);
    expect(publisherSubscription(world).status.kind).toBe('active');
    expect(localSubscriptionIds(world)).toEqual([world.subscriptionId()]);
    // Ana was saved before it subscribed: no fact to react to. What happens after, is.
    await world.savePeople({ id: 'ana', name: 'Ana María' }, { id: 'bea', name: 'Bea' });
    await world.settle();
    expect(appliedSubjects(world)).toEqual(['ana@2', 'bea@1']);
  });

  it('reacts to what was recorded between the registration and the activation', async () => {
    const world = createWorld({ initialCopy: false });
    const id = await registerAtPublisher(world);
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    expect(world.subscriptionId()).toBe(id);
    expect(appliedSubjects(world)).toEqual(['ana@1']);
  });
});

describe('the publisher answers that it is in initial copy, and the subscriber knows it', () => {
  // The subscriber stopped mid-way, or a declaration that took the copy now says it does not.
  it('reads the initial copy from the start, then activates, when the declaration takes one', async () => {
    const world = createWorld({ initialCopy: true });
    await world.savePeople({ id: 'ana', name: 'Ana' });
    storeLocally(world, await registerAtPublisher(world));
    await world.settle();
    expect(dumpsRead(world)).toBeGreaterThan(0);
    expect(publisherSubscription(world).status.kind).toBe('active');
    expect(appliedSubjects(world)).toEqual(['ana@1']);
  });

  it('activates without reading what is left of it, when the declaration only reacts', async () => {
    const world = createWorld({ initialCopy: false });
    await world.savePeople({ id: 'ana', name: 'Ana' });
    const id = await registerAtPublisher(world);
    storeLocally(world, id);
    await world.settle();
    expect(dumpsRead(world)).toBe(0);
    expect(world.subscriptionId()).toBe(id);
    expect(publisherSubscription(world).status.kind).toBe('active');
    expect(appliedSubjects(world)).toEqual([]);
  });
});

describe('the publisher answers that it is in initial copy, and the subscriber does not know it', () => {
  // The subscriber stopped after the publisher registered it and before storing it.
  it('stores it, reads the initial copy and activates, when the declaration takes one', async () => {
    const world = createWorld({ initialCopy: true });
    await world.savePeople({ id: 'ana', name: 'Ana' });
    const id = await registerAtPublisher(world);
    await world.settle();
    expect(localSubscriptionIds(world)).toEqual([id]);
    expect(dumpsRead(world)).toBeGreaterThan(0);
    expect(appliedSubjects(world)).toEqual(['ana@1']);
  });

  it('stores it and activates without reading, when the declaration only reacts', async () => {
    const world = createWorld({ initialCopy: false });
    await world.savePeople({ id: 'ana', name: 'Ana' });
    const id = await registerAtPublisher(world);
    await world.settle();
    expect(localSubscriptionIds(world)).toEqual([id]);
    expect(dumpsRead(world)).toBe(0);
    expect(publisherSubscription(world).status.kind).toBe('active');
    expect(appliedSubjects(world)).toEqual([]);
  });
});

describe('the publisher answers that it is active, and the subscriber knows it', () => {
  // A restart, with the declaration as it was or changed: a copy is taken only when a
  // subscription starts.
  it.each([
    { before: true, after: true },
    { before: true, after: false },
    { before: false, after: false },
    { before: false, after: true },
  ])('changes nothing, from initialCopy $before to $after', async ({ before, after }) => {
    const world = createWorld({ initialCopy: before });
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.settle();
    const id = world.subscriptionId();
    const dumps = dumpsRead(world);
    const applied = appliedSubjects(world);
    world.restartSubscriber({ initialCopy: after });
    await world.settle();
    expect(world.subscriber.subscriber?.subscribingStates().get(PUBLISHER)).toEqual({
      kind: 'subscribed',
      subscriptionId: id,
    });
    expect(world.subscriptionId()).toBe(id);
    expect(dumpsRead(world)).toBe(dumps);
    expect(appliedSubjects(world)).toEqual(applied);
    await world.savePeople({ id: 'bea', name: 'Bea' });
    await world.settle();
    expect(appliedSubjects(world)).toEqual([...applied, 'bea@1']);
  });
});

describe('the publisher has a subscription the subscriber does not know', () => {
  // The subscriber's database lost it. One that keeps a copy rebuilds it: «rebuilds its
  // copy when the publisher has an active subscription it does not know», in
  // outcomes.test.ts. One that only reacts has nothing to rebuild:
  it('takes an active one as its own, and receives what was pending, when it only reacts', async () => {
    const world = createWorld({ initialCopy: false });
    await world.settle();
    const id = world.subscriptionId();
    await world.savePeople({ id: 'ana', name: 'Ana' });
    world.subscriberStore.subscriptions.clear();
    world.restartSubscriber({ initialCopy: false });
    await world.settle();
    expect(world.subscriptionId()).toBe(id);
    expect(localSubscriptionIds(world)).toEqual([id]);
    expect(dumpsRead(world)).toBe(0);
    expect(appliedSubjects(world)).toEqual(['ana@1']);
  });

  it('takes a stopped one as its own, which stays stopped, when it only reacts', async () => {
    const world = createWorld({ initialCopy: false });
    await world.settle();
    const subscription = publisherSubscription(world);
    world.publisherStore.subscriptions.set(subscription.id, {
      ...subscription,
      revision: subscription.revision + 1,
      status: { kind: 'stopped', stoppedAt: world.clock.now(), lastError: 'refused' },
    });
    await world.savePeople({ id: 'ana', name: 'Ana' });
    world.subscriberStore.subscriptions.clear();
    world.restartSubscriber({ initialCopy: false });
    await world.settle();
    expect(localSubscriptionIds(world)).toEqual([subscription.id]);
    expect(publisherSubscription(world).status.kind).toBe('stopped');
    expect(appliedSubjects(world)).toEqual([]);
  });
});

describe('the declaration', () => {
  it('is refused when initialCopy is neither true nor false', () => {
    const created = createSubscriber<MemoryTransaction>({
      application: SUBSCRIBER,
      deliveryUrl: `${SUBSCRIBER_URL}/v1/deliveries`,
      subscriptions: [
        {
          publisher: PUBLISHER,
          eventTypes: [createWorld().copy.changed],
          initialCopy: 'no' as unknown as boolean,
        },
      ],
      store: new MemorySubscriberStore(),
      publisherClient: {} as never,
      reporter: new RecordingReporter(),
    });
    expect(created._unsafeUnwrapErr().problems).toEqual([
      `the subscription to "${PUBLISHER}" has an initialCopy that is not true or false`,
    ]);
  });
});
