import { describe, expect, it } from 'vitest';
import { routes } from './http/routes.js';
import { toEnvelope, type LoggedEvent } from './events.js';
import { PERMANENT_WAITS_MS } from './subscriptions.js';
import {
  PERSON_CHANGED,
  PUBLISHER,
  PUBLISHER_URL,
  REFUSED_VALUE,
  SUBSCRIBER,
  SUBSCRIBER_URL,
  createWorld,
  personChangedQuotingTheValue,
  personChangedRefusingEmailsQuotingThem,
  personChangedThrowingWithTheValue,
  type World,
} from './__tests__/world.js';

/*
 * A validator may write the value it refused into its message, and the value can be personal
 * data. What the library sends to the other application and what it reports name the type,
 * the aggregate and the paths of the fields that fail, never what the validator said: the
 * cells «When an item of the dump is not valid» and «What a validator says» of
 * docs/state-model.md.
 */

const HOUR = 60 * 60 * 1000;

function subscriptionIdIn(world: World): string {
  return world.subscriptionId();
}

/** What the subscriber gets when it asks for the first page of `person.changed.v1`. */
async function askForTheFirstPageOverHttp(world: World): Promise<Response> {
  const url = `${PUBLISHER_URL}${routes.dump(subscriptionIdIn(world))}?type=${PERSON_CHANGED}&limit=10`;
  return world.network.fetch(url, {
    headers: { authorization: `Bearer test-application ${SUBSCRIBER}` },
  });
}

function subscribingState(world: World) {
  return world.subscriber.subscriber?.subscribingStates().get(PUBLISHER);
}

/** The subscriber's last error subscribing to the publisher, while it is still pending. */
function subscribingLastError(world: World): string | undefined {
  const state = subscribingState(world);
  return state?.kind === 'pending' ? state.lastError : undefined;
}

describe('an item of the dump that the publisher’s validator refuses, quoting it', () => {
  async function arranged(): Promise<World> {
    const world = createWorld({
      personChangedSchema: {
        publisher: personChangedQuotingTheValue,
        subscriber: personChangedQuotingTheValue,
      },
    });
    world.people.corrupt({ person: { id: 'ana', name: [REFUSED_VALUE] }, version: 3 });
    await world.pass();
    return world;
  }

  it('answers 500 with the type, the aggregate and the path that fails, and not the value', async () => {
    const world = await arranged();
    const response = await askForTheFirstPageOverHttp(world);
    const body = await response.text();
    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toEqual({
      error: {
        code: 'invalid-dump-item',
        message: `${PERSON_CHANGED}: subject ana, version 3, does not satisfy its schema at name`,
      },
    });
    expect(body).not.toContain(REFUSED_VALUE);
  });

  it('reaches the subscriber’s last error and its report after an hour without the value', async () => {
    const world = await arranged();
    expect(subscribingState(world)).toMatchObject({
      kind: 'pending',
      lastError: expect.stringContaining('does not satisfy its schema at name'),
    });
    expect(subscribingLastError(world)).not.toContain(REFUSED_VALUE);

    world.clock.advance(HOUR);
    await world.pass();
    expect(world.subscriberReporter.reported).toEqual([
      expect.objectContaining({
        kind: 'subscribing-failing-for-an-hour',
        publisher: PUBLISHER,
        lastError: expect.stringContaining(
          `invalid-dump-item: ${PERSON_CHANGED}: subject ana, version 3, does not satisfy its schema at name`,
        ),
      }),
    ]);
    expect(JSON.stringify(world.subscriberReporter.reported)).not.toContain(REFUSED_VALUE);
  });

  it('is reported by the publisher with the path that fails, and not the value', async () => {
    const world = await arranged();
    expect(world.publisherReporter.reported).toEqual([
      expect.objectContaining({
        kind: 'invalid-dump-item',
        item: {
          kind: 'does-not-satisfy-schema',
          subject: 'ana',
          subjectVersion: 3,
          where: { kind: 'paths', paths: ['name'] },
        },
      }),
    ]);
    expect(JSON.stringify(world.publisherReporter.reported)).not.toContain(REFUSED_VALUE);
  });
});

describe('an item of the dump whose validator throws, quoting it', () => {
  it('answers 500 saying the validator threw, and not what it threw', async () => {
    const world = createWorld({
      personChangedSchema: { publisher: personChangedThrowingWithTheValue },
    });
    world.people.corrupt({ person: { id: 'ana', name: REFUSED_VALUE }, version: 1 });
    await world.pass();
    const response = await askForTheFirstPageOverHttp(world);
    const body = await response.text();
    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toEqual({
      error: {
        code: 'invalid-dump-item',
        message: `${PERSON_CHANGED}: subject ana, version 1, could not be validated: its validator threw`,
      },
    });
    expect(body).not.toContain(REFUSED_VALUE);
    expect(subscribingLastError(world)).not.toContain(REFUSED_VALUE);
    expect(JSON.stringify(world.publisherReporter.reported)).not.toContain(REFUSED_VALUE);
  });
});

describe('an event the application records, that the publisher’s validator refuses', () => {
  it('fails the record, and hands the validator’s messages only to the application', async () => {
    const world = createWorld({ personChangedSchema: { publisher: personChangedQuotingTheValue } });
    const publisher = world.publisher.publisher;
    if (publisher === undefined) throw new Error('no publisher');
    const outcome = await world.publisherStore.transaction((transaction) =>
      publisher.record(transaction, [
        { type: PERSON_CHANGED, subject: 'ana', subjectVersion: 1, data: { id: 'ana', name: 7 } },
      ]),
    );
    expect(outcome._unsafeUnwrapErr()).toEqual({
      kind: 'schema-violation',
      type: PERSON_CHANGED,
      issues: ['name: 7 is not a name'],
      where: { kind: 'paths', paths: ['name'] },
    });
    expect(world.publisherStore.log).toEqual([]);
    expect(world.publisherReporter.reported).toEqual([]);
  });
});

describe('an item of the dump that the subscriber’s validator refuses, quoting it', () => {
  it('reaches its last error and its report after an hour without the value', async () => {
    const world = createWorld({
      personChangedSchema: { subscriber: personChangedRefusingEmailsQuotingThem },
    });
    await world.savePeople({ id: 'ana', name: REFUSED_VALUE });
    await world.pass();
    expect(subscribingState(world)).toMatchObject({
      kind: 'pending',
      lastError: `${PERSON_CHANGED} does not satisfy its schema at name`,
    });

    world.clock.advance(HOUR);
    await world.pass();
    expect(world.subscriberReporter.kinds()).toEqual(['subscribing-failing-for-an-hour']);
    expect(JSON.stringify(world.subscriberReporter.reported)).not.toContain(REFUSED_VALUE);
  });
});

describe('a delivery that the subscriber’s validator refuses, quoting it', () => {
  async function refusedDelivery(): Promise<World> {
    const world = createWorld({
      personChangedSchema: { subscriber: personChangedRefusingEmailsQuotingThem },
    });
    await world.settle();
    await world.savePeople({ id: 'ana', name: REFUSED_VALUE });
    return world;
  }

  it('answers 422 with the position, the type and the path that fails, and not the value', async () => {
    const world = await refusedDelivery();
    const [subscription] = world.subscriberStore.subscriptions.values();
    const [recorded] = world.publisherStore.log;
    if (subscription === undefined || recorded === undefined) throw new Error('nothing to deliver');
    const response = await world.network.fetch(`${SUBSCRIBER_URL}${routes.deliveries}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer test-application ${PUBLISHER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ subscription: subscription.id, events: [toEnvelope(recorded)] }),
    });
    const body = await response.text();
    expect(response.status).toBe(422);
    expect(JSON.parse(body)).toEqual({
      error: {
        code: 'event-does-not-satisfy-schema',
        message: `event ${recorded.position}: ${PERSON_CHANGED} does not satisfy its schema at name`,
      },
    });
    expect(body).not.toContain(REFUSED_VALUE);
  });

  it('stops the publisher’s queue and reports it without the value', async () => {
    const world = await refusedDelivery();
    await world.publisher.runners.publisher?.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      world.clock.advance(wait);
      await world.publisher.runners.publisher?.tick();
    }
    const subscription = world.publisherStore.subscriptions.get(world.subscriptionId());
    expect(subscription?.status).toMatchObject({
      kind: 'stopped',
      lastError: expect.stringContaining('does not satisfy its schema at name'),
    });
    expect(JSON.stringify(subscription)).not.toContain(REFUSED_VALUE);
    expect(world.publisherReporter.kinds()).toEqual(['delivery-stopped']);
    expect(JSON.stringify(world.publisherReporter.reported)).not.toContain(REFUSED_VALUE);
  });
});

describe('an event of the inbox that the subscriber’s validator refuses, quoting it', () => {
  it('stops processing and reports it without the value', async () => {
    const world = createWorld({
      personChangedSchema: { subscriber: personChangedRefusingEmailsQuotingThem },
    });
    await world.settle();
    const [subscription] = world.subscriberStore.subscriptions.values();
    if (subscription === undefined) throw new Error('no subscription');
    // Received before a deploy made the schema stricter: it is in the inbox, and now refused.
    const received: LoggedEvent = {
      id: crypto.randomUUID(),
      source: PUBLISHER,
      type: PERSON_CHANGED,
      subject: 'ana',
      subjectVersion: 1,
      time: world.clock.now(),
      position: 1,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      data: { id: 'ana', name: REFUSED_VALUE },
    };
    world.subscriberStore.inboxes.set(subscription.id, [received]);
    await world.subscriber.runners.subscriber?.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      world.clock.advance(wait);
      await world.subscriber.runners.subscriber?.tick();
    }
    expect(world.subscriberReporter.reported).toEqual([
      expect.objectContaining({
        kind: 'processing-stopped',
        position: 1,
        lastError: `${PERSON_CHANGED} does not satisfy its schema at name`,
      }),
    ]);
    expect(JSON.stringify(world.subscriberReporter.reported)).not.toContain(REFUSED_VALUE);
  });
});
