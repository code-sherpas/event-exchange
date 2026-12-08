import { describe, expect, it } from 'vitest';
import { toEnvelope, type LoggedEvent } from './events.js';
import { PERMANENT_WAITS_MS } from './subscriptions.js';
import { PERSON_CHANGED, PUBLISHER, createWorld, type World } from './__tests__/world.js';

/*
 * A subscription's inbox, in the subscriber: one test per cell of the table in
 * docs/state-model.md («Bandeja de una suscripción (en el suscriptor)»).
 */

type State = 'running' | 'stopped';

function own(world: World) {
  const subscriber = world.subscriber.subscriber;
  if (subscriber === undefined) throw new Error('no subscriber');
  return subscriber;
}

function local(world: World) {
  const [subscription] = world.subscriberStore.subscriptions.values();
  if (subscription === undefined) throw new Error('no local subscription');
  return subscription;
}

function inbox(world: World): readonly LoggedEvent[] {
  return world.subscriberStore.inboxes.get(local(world).id) ?? [];
}

function event(
  position: number,
  subject: string,
  data: unknown = { id: subject, name: subject },
): LoggedEvent {
  return {
    id: crypto.randomUUID(),
    source: PUBLISHER,
    type: PERSON_CHANGED,
    subject,
    subjectVersion: position,
    time: new Date('2026-12-08T10:00:00.000Z'),
    position,
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    data,
  };
}

function deliver(world: World, events: readonly LoggedEvent[], caller = PUBLISHER) {
  return own(world).receive(caller, {
    subscription: local(world).id,
    events: events.map(toEnvelope),
  });
}

async function arrange(state: State): Promise<World> {
  const world = createWorld();
  await world.settle();
  if (state === 'stopped') {
    const subscription = local(world);
    world.subscriberStore.subscriptions.set(subscription.id, {
      ...subscription,
      revision: subscription.revision + 1,
      processing: {
        kind: 'stopped',
        stoppedAt: world.clock.now(),
        lastError: 'the handler failed',
      },
    });
  }
  return world;
}

describe.each(['running', 'stopped'] as const)('an inbox that is %s', (state) => {
  it('stores a batch with greater positions and accepts it up to its last', async () => {
    const world = await arrange(state);
    const outcome = await deliver(world, [event(1, 'ana'), event(2, 'bea')]);
    expect(outcome._unsafeUnwrap()._unsafeUnwrap()).toEqual({ acceptedUpTo: 2 });
    expect(inbox(world).map(({ position }) => position)).toEqual([1, 2]);
    expect(local(world).lastReceivedPosition).toBe(2);
  });

  it('accepts a batch it already received without storing it again', async () => {
    const world = await arrange(state);
    await deliver(world, [event(1, 'ana'), event(2, 'bea')]);
    const outcome = await deliver(world, [event(1, 'ana'), event(2, 'bea')]);
    expect(outcome._unsafeUnwrap()._unsafeUnwrap()).toEqual({ acceptedUpTo: 2 });
    expect(inbox(world)).toHaveLength(2);
  });

  it('refuses the whole batch when one event does not satisfy its schema', async () => {
    const world = await arrange(state);
    const outcome = await deliver(world, [event(1, 'ana'), event(2, 'bea', { id: 'bea' })]);
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toMatchObject({
      kind: 'event-does-not-satisfy-schema',
      position: 2,
    });
    expect(inbox(world)).toEqual([]);
    expect(local(world).lastReceivedPosition).toBe(0);
  });
});

describe('processing a running inbox', () => {
  it('applies an event, deletes it and goes on to the next', async () => {
    const world = await arrange('running');
    await deliver(world, [event(1, 'ana'), event(2, 'bea')]);
    await world.subscriber.runners.subscriber?.tick();
    expect(inbox(world)).toEqual([]);
    expect([...world.copy.byId.keys()]).toEqual(['ana', 'bea']);
  });

  it('retries a transient failure with a growing wait, keeping the event, and reports nothing on recovering', async () => {
    const world = await arrange('running');
    await deliver(world, [event(1, 'ana')]);
    world.copy.failWith = { kind: 'transient', reason: 'bea is not there yet' };
    await world.subscriber.runners.subscriber?.tick();
    expect(local(world).processing).toMatchObject({
      kind: 'running',
      health: { kind: 'retrying', transientFailures: 1 },
    });
    expect(inbox(world)).toHaveLength(1);
    world.copy.failWith = undefined;
    world.clock.advance(1000);
    await world.subscriber.runners.subscriber?.tick();
    expect(local(world).processing).toEqual({ kind: 'running', health: { kind: 'healthy' } });
    expect(inbox(world)).toEqual([]);
    expect(world.subscriberReporter.reported).toEqual([]);
  });

  it('stops after five retries of a permanent failure and reports it, keeping the event', async () => {
    const world = await arrange('running');
    await deliver(world, [event(1, 'ana')]);
    world.copy.failWith = { kind: 'permanent', reason: 'ana cannot be stored' };
    await world.subscriber.runners.subscriber?.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      expect(local(world).processing.kind).toBe('running');
      world.clock.advance(wait);
      await world.subscriber.runners.subscriber?.tick();
    }
    expect(local(world).processing).toMatchObject({
      kind: 'stopped',
      lastError: 'ana cannot be stored',
    });
    expect(world.subscriberReporter.reported).toEqual([
      expect.objectContaining({
        kind: 'processing-stopped',
        position: 1,
        lastError: 'ana cannot be stored',
      }),
    ]);
    expect(inbox(world)).toHaveLength(1);
  });

  it('treats a handler that throws as a permanent failure', async () => {
    const world = await arrange('running');
    await deliver(world, [event(1, 'ana')]);
    world.copy.failWith = 'throw';
    await world.subscriber.runners.subscriber?.tick();
    expect(local(world).processing).toMatchObject({
      health: { permanentFailures: 1, transientFailures: 0 },
    });
  });

  it('treats the database failing as transient', async () => {
    const world = await arrange('running');
    await deliver(world, [event(1, 'ana')]);
    world.subscriberStore.outage.start();
    await world.subscriber.runners.subscriber?.tick();
    world.subscriberStore.outage.end();
    world.clock.advance(1000);
    await world.subscriber.runners.subscriber?.tick();
    expect(world.copy.byId.has('ana')).toBe(true);
    expect(world.subscriberReporter.reported).toEqual([]);
  });

  it('reports once when it has failed for an hour, and goes on retrying', async () => {
    const world = await arrange('running');
    await deliver(world, [event(1, 'ana')]);
    world.copy.failWith = { kind: 'transient', reason: 'not yet' };
    for (let minutes = 0; minutes <= 70; minutes += 5) {
      await world.subscriber.runners.subscriber?.tick();
      world.clock.advance(5 * 60 * 1000);
    }
    expect(world.subscriberReporter.kinds()).toEqual(['processing-failing-for-an-hour']);
    expect(local(world).processing.kind).toBe('running');
  });

  it('refuses to resume what is not stopped', async () => {
    const world = await arrange('running');
    expect((await own(world).resume(local(world).id))._unsafeUnwrap()).toBe('not-stopped');
  });
});

describe('a stopped inbox', () => {
  it('processes nothing', async () => {
    const world = await arrange('stopped');
    await deliver(world, [event(1, 'ana')]);
    await world.subscriber.runners.subscriber?.tick();
    expect(inbox(world)).toHaveLength(1);
    expect(world.copy.byId.size).toBe(0);
  });

  it('resumes, back to running, and retries at once', async () => {
    const world = await arrange('stopped');
    await deliver(world, [event(1, 'ana')]);
    expect((await own(world).resume(local(world).id))._unsafeUnwrap()).toBe('resumed');
    expect(local(world).processing).toEqual({ kind: 'running', health: { kind: 'healthy' } });
    await world.subscriber.runners.subscriber?.tick();
    expect(world.copy.byId.has('ana')).toBe(true);
  });
});

describe('who may deliver', () => {
  it('refuses a delivery to a subscription that does not exist', async () => {
    const world = await arrange('running');
    const outcome = await own(world).receive(PUBLISHER, {
      subscription: '6f1c2b9a-8e4d-4f30-92ab-45cd00000000',
      events: [toEnvelope(event(1, 'ana'))],
    });
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'subscription-not-found' });
  });

  it('refuses a delivery from another publisher', async () => {
    const world = await arrange('running');
    const outcome = await deliver(world, [event(1, 'ana')], 'outsider-worker');
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ kind: 'not-your-subscription' });
    expect(inbox(world)).toEqual([]);
  });

  it('refuses a batch whose events are not in order, or that is not a batch', async () => {
    const world = await arrange('running');
    const outOfOrder = await deliver(world, [event(2, 'bea'), event(1, 'ana')]);
    expect(outOfOrder._unsafeUnwrap()._unsafeUnwrapErr()).toMatchObject({ kind: 'invalid-batch' });
    const notABatch = await own(world).receive(PUBLISHER, { events: 'nothing' });
    expect(notABatch._unsafeUnwrap()._unsafeUnwrapErr()).toMatchObject({ kind: 'invalid-batch' });
  });

  it('refuses an event of a type it did not subscribe to', async () => {
    const world = await arrange('running');
    const outcome = await deliver(world, [{ ...event(1, 'ana'), type: 'person.renamed.v1' }]);
    expect(outcome._unsafeUnwrap()._unsafeUnwrapErr()).toMatchObject({
      kind: 'type-not-in-subscription',
    });
  });

  it('answers a store that is down with a failure the publisher retries', async () => {
    const world = await arrange('running');
    world.subscriberStore.outage.start();
    expect((await deliver(world, [event(1, 'ana')])).isErr()).toBe(true);
  });
});
