import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { errAsync } from 'neverthrow';
import type { PoolClient } from 'pg';
import type {
  EventToAppend,
  LoggedEvent,
  PublisherSubscription,
} from '@code-sherpas/event-exchange';
import { createTestDatabase, type TestDatabase } from '../../../tests/support/postgres.js';
import {
  createPostgresAccessTokenCache,
  createPostgresLeaseStore,
  createPostgresPublisherStore,
  createPostgresSubscriberStore,
} from './stores.js';

/*
 * The storage against a real Postgres, with concurrency: concurrent records commit in
 * order, two runners never deliver at once, a gap is harmless, two writers of one
 * subscription never overwrite each other, and a repeated delivery is stored once.
 */

const APPLICATION = 'people-web-service';
let db: TestDatabase;

beforeEach(async () => {
  db = await createTestDatabase();
});

afterEach(async () => {
  await db.drop();
});

function event(subject: string): EventToAppend {
  return {
    id: randomUUID(),
    source: APPLICATION,
    type: 'person.changed.v1',
    subject,
    subjectVersion: 1,
    time: new Date('2026-12-08T10:00:00.123Z'),
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    data: { id: subject, name: subject.toUpperCase(), tags: ['a'], nested: { ok: true } },
  };
}

function publisherStore() {
  return createPostgresPublisherStore(db.database, { application: APPLICATION });
}

async function positions(): Promise<number[]> {
  const result = await db.pool.query(
    'select position from event_exchange.published_event order by position',
  );
  return result.rows.map((row: { position: string }) => Number(row.position));
}

/** Opens a transaction that stays open until `release` is called. */
async function openTransaction() {
  const client = await db.pool.connect();
  await client.query('begin');
  return {
    client,
    async commit() {
      await client.query('commit');
      client.release();
    },
    async rollback() {
      await client.query('rollback');
      client.release();
    },
  };
}

describe('the log', () => {
  it('stores an event and reads it back as it was recorded', async () => {
    const store = publisherStore();
    const appended = await db.database.transaction((client: PoolClient) =>
      store.appendEvents(client, [event('ana')]).match(
        (logged) => logged,
        (failure) => Promise.reject(failure),
      ),
    );
    expect(appended[0]?.position).toBe(1);
    const read = (await store.readEventsAfter(0, ['person.changed.v1'], 10))._unsafeUnwrap();
    expect(read).toEqual<LoggedEvent[]>([{ ...event('ana'), id: appended[0]!.id, position: 1 }]);
    expect((await store.readEventsAfter(0, ['person.deleted.v1'], 10))._unsafeUnwrap()).toEqual([]);
  });

  it('makes a second recording wait until the first commits, so positions commit in order', async () => {
    const store = publisherStore();
    const first = await openTransaction();
    (await store.appendEvents(first.client, [event('ana')]))._unsafeUnwrap();

    const second = await openTransaction();
    let secondDone = false;
    const secondAppend = store.appendEvents(second.client, [event('bea')]).map((logged) => {
      secondDone = true;
      return logged;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(secondDone).toBe(false);
    expect(await positions()).toEqual([]);

    await first.commit();
    const secondLogged = (await secondAppend)._unsafeUnwrap();
    // Nobody can see the second without the first, whatever happens next.
    expect(await positions()).toEqual([1]);
    await second.commit();
    expect(secondLogged[0]?.position).toBe(2);
    expect(await positions()).toEqual([1, 2]);
  });

  it('does not make an operation that records nothing wait', async () => {
    const store = publisherStore();
    const recording = await openTransaction();
    (await store.appendEvents(recording.client, [event('ana')]))._unsafeUnwrap();
    const other = await openTransaction();
    await other.client.query('select 1');
    await other.commit();
    await recording.commit();
  });

  it('leaves a harmless gap when a recording rolls back', async () => {
    const store = publisherStore();
    const rolledBack = await openTransaction();
    (await store.appendEvents(rolledBack.client, [event('ana')]))._unsafeUnwrap();
    await rolledBack.rollback();
    const committed = await openTransaction();
    (await store.appendEvents(committed.client, [event('bea')]))._unsafeUnwrap();
    await committed.commit();
    expect(await positions()).toEqual([2]);
    const read = (await store.readEventsAfter(0, ['person.changed.v1'], 10))._unsafeUnwrap();
    expect(read.map(({ subject, position }) => [subject, position])).toEqual([['bea', 2]]);
    expect((await store.highestPosition())._unsafeUnwrap()).toBe(2);
  });

  it('records many concurrent operations without losing or reordering any', async () => {
    const store = publisherStore();
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        db.database.transaction((client: PoolClient) =>
          store.appendEvents(client, [event(`p${index}a`), event(`p${index}b`)]).match(
            () => undefined,
            (failure) => Promise.reject(failure),
          ),
        ),
      ),
    );
    const read = (await store.readEventsAfter(0, ['person.changed.v1'], 100))._unsafeUnwrap();
    expect(read).toHaveLength(50);
    // Each operation's two events are consecutive: one operation's events are never interleaved with another's.
    for (let index = 0; index < 50; index += 2)
      expect(read[index]?.subject.replace(/a$/, '')).toBe(
        read[index + 1]?.subject.replace(/b$/, ''),
      );
  });
});

function subscription(overrides: Partial<PublisherSubscription> = {}): PublisherSubscription {
  return {
    id: randomUUID(),
    subscriber: 'school-web-application',
    types: ['person.changed.v1', 'person.deleted.v1'],
    deliveryUrl: 'https://school.test/v1/deliveries',
    registeredAtPosition: 0,
    acceptedUpTo: 0,
    createdAt: new Date('2026-12-08T10:00:00.000Z'),
    revision: 1,
    status: { kind: 'initial-copy', staleReported: false },
    ...overrides,
  };
}

describe('the publisher subscriptions', () => {
  it('round-trips every status', async () => {
    const store = publisherStore();
    const stored = subscription();
    expect((await store.insertSubscription(stored))._unsafeUnwrap()).toBe('inserted');
    for (const status of [
      { kind: 'active', health: { kind: 'healthy' } },
      {
        kind: 'active',
        health: {
          kind: 'retrying',
          failingSince: new Date('2026-12-08T10:00:00.000Z'),
          nextAttemptAt: new Date('2026-12-08T10:01:00.000Z'),
          transientFailures: 2,
          permanentFailures: 1,
          lastError: 'no',
          longFailureReported: true,
        },
      },
      { kind: 'stopped', stoppedAt: new Date('2026-12-08T11:00:00.000Z'), lastError: 'refused' },
      { kind: 'initial-copy', staleReported: true },
    ] as const) {
      const current = (await store.findSubscriptionById(stored.id))._unsafeUnwrap()!;
      const next = {
        ...current,
        revision: current.revision + 1,
        acceptedUpTo: current.acceptedUpTo + 1,
        status,
      };
      expect((await store.saveSubscription(next))._unsafeUnwrap()).toBe('saved');
      expect((await store.findSubscriptionById(stored.id))._unsafeUnwrap()).toEqual(next);
    }
  });

  it('lets one subscription per subscriber exist, even when two requests race', async () => {
    const store = publisherStore();
    const outcomes = await Promise.all([
      store.insertSubscription(subscription()),
      store.insertSubscription(subscription()),
    ]);
    expect(outcomes.map((outcome) => outcome._unsafeUnwrap()).sort()).toEqual([
      'inserted',
      'subscriber-already-subscribed',
    ]);
  });

  it('saves only one of two writers that read the same revision', async () => {
    const store = publisherStore();
    const stored = subscription();
    await store.insertSubscription(stored);
    const outcomes = await Promise.all([
      store.saveSubscription({ ...stored, revision: 2, acceptedUpTo: 5 }),
      store.saveSubscription({
        ...stored,
        revision: 2,
        status: { kind: 'stopped', stoppedAt: new Date(), lastError: 'x' },
      }),
    ]);
    expect(outcomes.map((outcome) => outcome._unsafeUnwrap()).sort()).toEqual([
      'changed-meanwhile',
      'saved',
    ]);
    expect(
      (await store.saveSubscription({ ...stored, id: randomUUID(), revision: 2 }))._unsafeUnwrap(),
    ).toBe('not-found');
  });

  it('deletes delivered events past the cutoff, and keeps what someone has not accepted', async () => {
    const store = publisherStore();
    await db.database.transaction((client: PoolClient) =>
      store.appendEvents(client, [event('ana'), event('bea')]).match(
        () => undefined,
        (failure) => Promise.reject(failure),
      ),
    );
    await store.insertSubscription(subscription({ acceptedUpTo: 1 }));
    const deleted = await store.deleteDeliveredEventsRecordedBefore(
      new Date('2026-12-09T00:00:00.000Z'),
    );
    expect(deleted._unsafeUnwrap()).toBe(1);
    expect(await positions()).toEqual([2]);
    const counted = (await store.countEventsAfter(1, ['person.changed.v1']))._unsafeUnwrap();
    expect(counted).toEqual({ count: 1, oldest: new Date('2026-12-08T10:00:00.123Z') });
  });

  it('keeps an event that one subscription of its type accepted and another has not', async () => {
    const store = publisherStore();
    await db.database.transaction((client: PoolClient) =>
      store.appendEvents(client, [event('ana'), event('bea')]).match(
        () => undefined,
        (failure) => Promise.reject(failure),
      ),
    );
    await store.insertSubscription(subscription({ acceptedUpTo: 2 }));
    await store.insertSubscription(
      subscription({
        subscriber: 'library-worker',
        deliveryUrl: 'https://library.test/v1/deliveries',
        acceptedUpTo: 1,
      }),
    );
    const deleted = await store.deleteDeliveredEventsRecordedBefore(
      new Date('2026-12-09T00:00:00.000Z'),
    );
    expect(deleted._unsafeUnwrap()).toBe(1);
    expect(await positions()).toEqual([2]);
  });
});

describe('the subscriber store', () => {
  const PUBLISHER = 'people-web-service';

  async function withSubscription() {
    const store = createPostgresSubscriberStore(db.database);
    const id = randomUUID();
    (
      await store.replaceSubscription({
        id,
        publisher: PUBLISHER,
        types: ['person.changed.v1'],
        lastReceivedPosition: 0,
        revision: 1,
        processing: { kind: 'running', health: { kind: 'healthy' } },
      })
    )._unsafeUnwrap();
    return { store, id };
  }

  function received(position: number): LoggedEvent {
    return { ...event(`p${position}`), position };
  }

  it('stores a repeated batch once, even when the two deliveries race', async () => {
    const { store, id } = await withSubscription();
    const batch = [received(1), received(2), received(3)];
    const outcomes = await Promise.all([
      store.receiveEvents(id, batch),
      store.receiveEvents(id, batch),
    ]);
    for (const outcome of outcomes)
      expect(outcome._unsafeUnwrap()).toEqual({ kind: 'received', acceptedUpTo: 3 });
    expect((await store.inboxSummary(id))._unsafeUnwrap().count).toBe(3);
    expect((await store.findSubscriptionById(id))._unsafeUnwrap()?.lastReceivedPosition).toBe(3);
  });

  it('answers that a subscription it does not have is unknown', async () => {
    const store = createPostgresSubscriberStore(db.database);
    expect((await store.receiveEvents(randomUUID(), [received(1)]))._unsafeUnwrap()).toEqual({
      kind: 'unknown-subscription',
    });
  });

  it('reads the oldest event and deletes it only when the transaction commits', async () => {
    const { store, id } = await withSubscription();
    await store.receiveEvents(
      id,
      [received(2), received(1)].sort((a, b) => a.position - b.position),
    );
    const rolledBack = await store.transaction((client) =>
      store
        .oldestInboxEvent(client, id)
        .andThen((oldest) => store.deleteInboxEvent(client, id, oldest!.position))
        .andThen(() => errAsync('the handler failed')),
    );
    expect(rolledBack._unsafeUnwrapErr()).toBe('the handler failed');
    expect((await store.inboxSummary(id))._unsafeUnwrap().count).toBe(2);
    const committed = await store.transaction((client) =>
      store
        .oldestInboxEvent(client, id)
        .andThen((oldest) =>
          store.deleteInboxEvent(client, id, oldest!.position).map(() => oldest!.position),
        ),
    );
    expect(committed._unsafeUnwrap()).toBe(1);
    expect((await store.inboxSummary(id))._unsafeUnwrap().count).toBe(1);
  });

  it('keeps the receiving mark when the subscription is saved', async () => {
    const { store, id } = await withSubscription();
    const before = (await store.findSubscriptionById(id))._unsafeUnwrap()!;
    await store.receiveEvents(id, [received(7)]);
    const saved = await store.saveSubscription({
      ...before,
      revision: 2,
      processing: {
        kind: 'stopped',
        stoppedAt: new Date('2026-12-08T10:00:00.000Z'),
        lastError: 'no',
      },
    });
    expect(saved._unsafeUnwrap()).toBe('saved');
    expect((await store.findSubscriptionById(id))._unsafeUnwrap()).toMatchObject({
      lastReceivedPosition: 7,
      processing: { kind: 'stopped', lastError: 'no' },
    });
  });

  it('deletes the inbox with the subscription', async () => {
    const { store, id } = await withSubscription();
    await store.receiveEvents(id, [received(1)]);
    expect((await store.deleteSubscription(id))._unsafeUnwrap()).toBe('deleted');
    const left = await db.pool.query('select count(*) from event_exchange.received_event');
    expect(Number(left.rows[0].count)).toBe(0);
  });
});

describe('the lease', () => {
  it('lets one of many runners hold it at a time, and another take it once it expires', async () => {
    const leases = createPostgresLeaseStore(db.database.pool);
    const now = new Date('2026-12-08T10:00:00.000Z');
    const until = new Date('2026-12-08T10:00:30.000Z');
    const attempts = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        leases.acquire('event-exchange-publisher', `runner-${index}`, until, now),
      ),
    );
    const holders = attempts.map((attempt) => attempt._unsafeUnwrap()).filter(Boolean);
    expect(holders).toHaveLength(1);
    const later = new Date('2026-12-08T10:00:31.000Z');
    expect(
      (
        await leases.acquire(
          'event-exchange-publisher',
          'runner-late',
          new Date('2026-12-08T10:01:00.000Z'),
          later,
        )
      )._unsafeUnwrap(),
    ).toBe(true);
  });

  it('claims a periodic job once per period', async () => {
    const leases = createPostgresLeaseStore(db.database.pool);
    const now = new Date('2026-12-08T10:00:00.000Z');
    const dayAgo = new Date('2026-12-07T10:00:00.000Z');
    expect((await leases.claimPeriodicJob('retention', now, dayAgo))._unsafeUnwrap()).toBe(true);
    expect((await leases.claimPeriodicJob('retention', now, dayAgo))._unsafeUnwrap()).toBe(false);
    const tomorrow = new Date('2026-12-09T10:00:00.000Z');
    expect((await leases.claimPeriodicJob('retention', tomorrow, now))._unsafeUnwrap()).toBe(true);
  });
});

describe('the access token cache', () => {
  it('keeps one token per audience, replaced when written again', async () => {
    const cache = createPostgresAccessTokenCache(db.database.pool);
    expect((await cache.read('https://people.test'))._unsafeUnwrap()).toBeUndefined();
    await cache.write('https://people.test', {
      ciphertext: 'one',
      expiresAt: new Date('2026-12-09T10:00:00.000Z'),
    });
    await cache.write('https://people.test', {
      ciphertext: 'two',
      expiresAt: new Date('2026-12-10T10:00:00.000Z'),
    });
    expect((await cache.read('https://people.test'))._unsafeUnwrap()).toEqual({
      ciphertext: 'two',
      expiresAt: new Date('2026-12-10T10:00:00.000Z'),
    });
    await cache.delete('https://people.test');
    expect((await cache.read('https://people.test'))._unsafeUnwrap()).toBeUndefined();
  });
});
