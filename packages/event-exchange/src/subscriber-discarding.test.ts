import { describe, expect, it } from 'vitest';
import type { LoggedEvent } from './events.js';
import type { DiscardedEvent, ReportedFailure } from './ports.js';
import { MAX_DISCARDED_EVENTS_REPORTED } from './subscriber.js';
import {
  PERSON_CHANGED,
  PERSON_DELETED,
  PUBLISHER,
  PUBLISHER_URL,
  createWorld,
  type World,
} from './__tests__/world.js';

/*
 * «Replacing or unsubscribing a subscription with its inbox, in its subscriber», in docs/state-model.md: a
 * subscription stored in the place of another one for the same publisher, or unsubscribed,
 * takes its inbox with it. What that inbox had not processed is reported once, as
 * `unprocessed-events-discarded`, and then it is gone. An empty inbox reports nothing.
 * One test per cell.
 */

type Inbox = 'empty' | 'with events';
type Declaration = 'takes the initial copy' | 'only reacts';

const TRANSIENT = { kind: 'transient', reason: 'the database is busy' } as const;

/** A subscriber subscribed, and its inbox as the cell needs it: empty, or with two events it could not process. */
async function subscribedWith(inbox: Inbox, declaration: Declaration): Promise<World> {
  const world = createWorld({ initialCopy: declaration === 'takes the initial copy' });
  await world.settle();
  if (inbox === 'with events') {
    world.copy.failWith = TRANSIENT;
    await world.savePeople({ id: 'ana', name: 'Ana' });
    await world.deletePerson('ana');
    await world.settle();
  }
  return world;
}

/** What the subscriber holds, unprocessed, for its subscription: as a report would name it. */
function unprocessed(world: World, subscriptionId: string): readonly DiscardedEvent[] {
  return (world.subscriberStore.inboxes.get(subscriptionId) ?? []).map((event) => ({
    publisher: event.source,
    type: event.type,
    id: event.id,
    subject: event.subject,
    position: event.position,
  }));
}

function discardReports(world: World): readonly ReportedFailure[] {
  return world.subscriberReporter.reported.filter(
    (failure) => failure.kind === 'unprocessed-events-discarded',
  );
}

/** The publisher deleted its side by hand: at the next start it creates another one. */
function publisherLosesIt(world: World): void {
  world.publisherStore.subscriptions.clear();
}

/**
 * The publisher has an active subscription the subscriber does not know, while the
 * subscriber has another stored for it: the one the publisher had was deleted there and
 * subscribed again by someone else's hand.
 */
function publisherHasAnother(world: World): void {
  const [only] = world.publisherStore.subscriptions.values();
  if (only === undefined) throw new Error('no subscription at the publisher');
  world.publisherStore.subscriptions.clear();
  const another = { ...only, id: '0b6f8f4e-3c1d-4a2b-9e7f-5d4c3b2a1f00' };
  world.publisherStore.subscriptions.set(another.id, another);
}

/** Its database goes down at the moment the subscription is about to be deleted, once. */
function databaseFailsWhenDeleting(world: World): void {
  const store = world.subscriberStore;
  const deleteSubscription = store.deleteSubscription.bind(store);
  store.deleteSubscription = function deleteWhileTheDatabaseIsDown(
    subscriptionId: string,
    namedAtMost: number,
  ) {
    store.deleteSubscription = deleteSubscription;
    store.outage.start();
    const failed = deleteSubscription(subscriptionId, namedAtMost);
    store.outage.end();
    return failed;
  };
}

/** Its handler keeps failing until the inbox stops, as after a permanent failure. */
async function untilProcessingStops(world: World): Promise<void> {
  for (let round = 0; round < 8; round++) {
    world.clock.advance(60 * 60 * 1000);
    await world.pass();
  }
}

/** Its database goes down at the moment the subscription is about to be replaced, once. */
function databaseFailsWhenReplacing(world: World): void {
  const store = world.subscriberStore;
  const replaceSubscription = store.replaceSubscription.bind(store);
  store.replaceSubscription = function replaceWhileTheDatabaseIsDown(subscription, namedAtMost) {
    store.replaceSubscription = replaceSubscription;
    store.outage.start();
    const failed = replaceSubscription(subscription, namedAtMost);
    store.outage.end();
    return failed;
  };
}

describe('a subscription replaced by another one for its publisher', () => {
  it.each([
    { how: 'the publisher lost it', declaration: 'takes the initial copy', inbox: 'empty' },
    { how: 'the publisher lost it', declaration: 'only reacts', inbox: 'empty' },
    { how: 'the publisher lost it', declaration: 'takes the initial copy', inbox: 'with events' },
    { how: 'the publisher lost it', declaration: 'only reacts', inbox: 'with events' },
    { how: 'the publisher has another', declaration: 'takes the initial copy', inbox: 'empty' },
    { how: 'the publisher has another', declaration: 'only reacts', inbox: 'empty' },
    {
      how: 'the publisher has another',
      declaration: 'takes the initial copy',
      inbox: 'with events',
    },
    { how: 'the publisher has another', declaration: 'only reacts', inbox: 'with events' },
  ] as const)(
    '$how, when it $declaration, with its inbox $inbox: reported only when it held events, then gone',
    async ({ how, declaration, inbox }) => {
      const world = await subscribedWith(inbox, declaration);
      const replacedId = world.subscriptionId();
      const held = unprocessed(world, replacedId);
      expect(held).toHaveLength(inbox === 'empty' ? 0 : 2);
      if (how === 'the publisher lost it') publisherLosesIt(world);
      else publisherHasAnother(world);
      world.copy.failWith = undefined;
      const appliedBefore = world.copy.applied.length;

      world.restartSubscriber({ initialCopy: declaration === 'takes the initial copy' });
      await world.settle();

      const newId = world.subscriptionId();
      expect(newId).not.toBe(replacedId);
      expect([...world.subscriberStore.subscriptions.keys()]).toEqual([newId]);
      expect(world.subscriberStore.inboxes.has(replacedId)).toBe(false);
      expect(discardReports(world)).toEqual(
        inbox === 'empty'
          ? []
          : [
              {
                kind: 'unprocessed-events-discarded',
                subscriptionId: replacedId,
                publisher: PUBLISHER,
                cause: { kind: 'replaced', by: newId },
                count: 2,
                events: held,
                truncated: false,
              },
            ],
      );
      // The discarded events were never handed to a handler.
      const handled = world.copy.applied
        .slice(appliedBefore)
        .filter(({ type }) => type === PERSON_DELETED);
      expect(handled).toEqual([]);
    },
  );

  it('reports what a stopped inbox held when it is replaced, and it is gone', async () => {
    const world = await subscribedWith('with events', 'only reacts');
    const replacedId = world.subscriptionId();
    world.copy.failWith = { kind: 'permanent', reason: 'refused' };
    await untilProcessingStops(world);
    expect(world.subscriberStore.subscriptions.get(replacedId)?.processing.kind).toBe('stopped');
    const held = unprocessed(world, replacedId);
    publisherLosesIt(world);
    world.copy.failWith = undefined;
    world.restartSubscriber({ initialCopy: false });
    await world.settle();
    expect(world.subscriberStore.inboxes.has(replacedId)).toBe(false);
    expect(discardReports(world)).toEqual([
      {
        kind: 'unprocessed-events-discarded',
        subscriptionId: replacedId,
        publisher: PUBLISHER,
        cause: { kind: 'replaced', by: world.subscriptionId() },
        count: 2,
        events: held,
        truncated: false,
      },
    ]);
  });

  it('names each discarded event by its publisher, type, id, subject and position, in order', async () => {
    const world = await subscribedWith('with events', 'only reacts');
    const replacedId = world.subscriptionId();
    const logged = [...world.publisherStore.log];
    publisherLosesIt(world);
    world.restartSubscriber({ initialCopy: false });
    await world.settle();
    const [report] = discardReports(world);
    expect(report).toMatchObject({
      subscriptionId: replacedId,
      count: 2,
      events: logged.map((event) => ({
        publisher: PUBLISHER,
        type: event.type,
        id: event.id,
        subject: 'ana',
        position: event.position,
      })),
    });
    expect(logged.map((event) => event.type)).toEqual([PERSON_CHANGED, PERSON_DELETED]);
  });

  it('discards and reports nothing when its database fails to store the new one, and does at the next pass', async () => {
    const world = await subscribedWith('with events', 'only reacts');
    const replacedId = world.subscriptionId();
    const held = unprocessed(world, replacedId);
    publisherLosesIt(world);
    world.copy.failWith = undefined;
    world.restartSubscriber({ initialCopy: false });
    databaseFailsWhenReplacing(world);
    (await world.subscriber.subscriber!.ensureSubscribed())._unsafeUnwrap();
    expect(discardReports(world)).toEqual([]);
    expect(unprocessed(world, replacedId)).toEqual(held);
    expect([...world.subscriberStore.subscriptions.keys()]).toEqual([replacedId]);
    world.clock.advance(60_000);
    await world.settle();
    expect(discardReports(world)).toMatchObject([{ subscriptionId: replacedId, events: held }]);
  });

  it('discards and reports nothing while the publisher does not answer', async () => {
    const world = await subscribedWith('with events', 'only reacts');
    const replacedId = world.subscriptionId();
    const held = unprocessed(world, replacedId);
    publisherLosesIt(world);
    world.network.takeDown(PUBLISHER_URL);
    world.restartSubscriber({ initialCopy: false });
    await world.settle();
    expect(discardReports(world)).toEqual([]);
    expect(unprocessed(world, replacedId)).toEqual(held);
    expect([...world.subscriberStore.subscriptions.keys()]).toEqual([replacedId]);
  });
});

describe('a subscription unsubscribed', () => {
  it('reports nothing when its inbox is empty', async () => {
    const world = await subscribedWith('empty', 'only reacts');
    const id = world.subscriptionId();
    expect(await world.subscriber.commandLine(['unsubscribe', id])).toMatchObject({ exitCode: 0 });
    expect(world.subscriberStore.subscriptions.size).toBe(0);
    expect(discardReports(world)).toEqual([]);
  });

  it.each(['running', 'stopped'] as const)(
    'reports what its inbox held, %s, and it is gone',
    async (processing) => {
      const world = await subscribedWith('with events', 'only reacts');
      const id = world.subscriptionId();
      if (processing === 'stopped') {
        world.copy.failWith = { kind: 'permanent', reason: 'refused' };
        await untilProcessingStops(world);
      }
      expect(world.subscriberStore.subscriptions.get(id)?.processing.kind).toBe(processing);
      const held = unprocessed(world, id);
      expect(held).toHaveLength(2);

      expect(await world.subscriber.commandLine(['unsubscribe', id])).toMatchObject({
        exitCode: 0,
      });

      expect(world.subscriberStore.subscriptions.size).toBe(0);
      expect(world.subscriberStore.inboxes.has(id)).toBe(false);
      expect(discardReports(world)).toEqual([
        {
          kind: 'unprocessed-events-discarded',
          subscriptionId: id,
          publisher: PUBLISHER,
          cause: { kind: 'unsubscribed' },
          count: 2,
          events: held,
          truncated: false,
        },
      ]);
    },
  );

  it('discards and reports nothing while the publisher does not answer', async () => {
    const world = await subscribedWith('with events', 'only reacts');
    const id = world.subscriptionId();
    const held = unprocessed(world, id);
    world.network.takeDown(PUBLISHER_URL);
    expect(await world.subscriber.commandLine(['unsubscribe', id])).toMatchObject({ exitCode: 1 });
    expect(unprocessed(world, id)).toEqual(held);
    expect(discardReports(world)).toEqual([]);
  });

  it('discards and reports nothing when its database fails to delete it', async () => {
    const world = await subscribedWith('with events', 'only reacts');
    const id = world.subscriptionId();
    const held = unprocessed(world, id);
    databaseFailsWhenDeleting(world);
    expect(await world.subscriber.commandLine(['unsubscribe', id])).toMatchObject({ exitCode: 1 });
    expect(unprocessed(world, id)).toEqual(held);
    expect(discardReports(world)).toEqual([]);
    // The publisher's side is already gone: running it again deletes it here, and reports.
    expect(await world.subscriber.commandLine(['unsubscribe', id])).toMatchObject({ exitCode: 0 });
    expect(discardReports(world)).toMatchObject([{ subscriptionId: id, events: held }]);
  });

  it('reports nothing for a subscription that does not exist', async () => {
    const world = await subscribedWith('with events', 'only reacts');
    expect(
      await world.subscriber.commandLine(['unsubscribe', '6f1c2b9a-8e4d-4f30-92ab-45cd00000000']),
    ).toMatchObject({ exitCode: 1 });
    expect(discardReports(world)).toEqual([]);
  });

  it('caps the list at 1,000, as David decided', () => {
    expect(MAX_DISCARDED_EVENTS_REPORTED).toBe(1000);
  });

  it.each([
    { held: 1000, named: 1000, truncated: false },
    { held: 1001, named: 1000, truncated: true },
  ])(
    'names at most the first $named of $held events in order, with the whole count, truncated $truncated',
    async ({ held, named, truncated }) => {
      const world = await subscribedWith('empty', 'only reacts');
      const id = world.subscriptionId();
      const received = Array.from({ length: held }, (_, index) => receivedEvent(index + 1));
      (await world.subscriberStore.receiveEvents(id, received))._unsafeUnwrap();

      expect(await world.subscriber.commandLine(['unsubscribe', id])).toMatchObject({
        exitCode: 0,
      });

      const [report] = discardReports(world);
      expect(report).toMatchObject({ subscriptionId: id, count: held, truncated });
      const events = report?.kind === 'unprocessed-events-discarded' ? report.events : [];
      expect(events.map((event) => event.position)).toEqual(
        received.slice(0, named).map((event) => event.position),
      );
      expect(world.subscriberStore.inboxes.has(id)).toBe(false);
    },
  );
});

/** An event of the publisher's, received and never processed, at `position`. */
function receivedEvent(position: number): LoggedEvent {
  return {
    id: `0b6f8f4e-3c1d-4a2b-9e7f-${String(position).padStart(12, '0')}`,
    source: PUBLISHER,
    type: PERSON_CHANGED,
    subject: `person-${position}`,
    subjectVersion: 1,
    time: new Date('2026-12-09T10:00:00.000Z'),
    position,
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    data: { id: `person-${position}`, name: 'Someone' },
  };
}
