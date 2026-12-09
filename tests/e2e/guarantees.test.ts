import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PERMANENT_WAITS_MS } from '@code-sherpas/event-exchange';
import { ManualClock } from '@code-sherpas/event-exchange/testing';
import { startTestIssuer, type TestIssuer } from '../support/oauth-issuer.js';
import {
  LIBRARY,
  PEOPLE,
  SCHOOL,
  clientOf,
  startCopy,
  startPeople,
  type Application,
  type PeopleApplication,
} from './applications.js';

/*
 * End to end: separate applications, each with its own Postgres database and HTTP
 * server, authenticated with OAuth 2.0 tokens from a local issuer. One test per
 * guarantee, and the initial copy, batches, versions, unsubscribing and a third
 * application joining.
 */

const ALL = ['person.changed.v1', 'person.changed.v2', 'person.deleted.v1'];

let issuer: TestIssuer;
let clock: ManualClock;
let running: Application[];

beforeEach(async () => {
  issuer = await startTestIssuer({
    clients: [PEOPLE, SCHOOL, LIBRARY].map(clientOf),
    profile: 'auth0',
  });
  clock = new ManualClock(new Date());
  running = [];
});

afterEach(async () => {
  for (const application of running.reverse()) await application.stop();
  await issuer.close();
});

async function people(
  allowList: Record<string, readonly string[]> = { [SCHOOL]: ALL, [LIBRARY]: ALL },
) {
  const application = await startPeople({ issuer, clock }, { allowList });
  running.push(application);
  return application;
}

async function copier(
  publisher: PeopleApplication,
  name = SCHOOL,
  types?: NonNullable<Parameters<typeof startCopy>[1]>['types'],
) {
  const application = await startCopy(
    { issuer, clock, name, publisherUrl: publisher.baseUrl },
    types === undefined ? {} : { types },
  );
  publisher.audiences[name] = application.baseUrl;
  running.push(application);
  return application;
}

/** Passes of every runner until the copies stop moving. */
async function settle(...applications: Application[]) {
  for (let round = 0; round < 6; round++)
    for (const application of applications) await application.tick();
}

async function personRows(application: PeopleApplication) {
  const { rows } = await application.db.pool.query(
    'select id, name, version from person order by id',
  );
  return rows;
}

async function logged(application: PeopleApplication) {
  const { rows } = await application.db.pool.query(
    'select count(*)::int as count from event_exchange.published_event',
  );
  return (rows[0] as { count: number }).count;
}

describe('the guarantees', () => {
  it('stores the change and its event together, or neither', async () => {
    const publisher = await people();
    await publisher.savePeople([{ id: 'ana', name: 'Ana' }]);
    await expect(
      publisher.savePeople([{ id: 'bea', name: 'Bea' }], { failAfterRecording: true }),
    ).rejects.toThrow();
    expect((await personRows(publisher)).map((row) => row.id)).toEqual(['ana']);
    expect(await logged(publisher)).toBe(1);
  });

  it('delivers everything to a subscriber that was down, once it is back', async () => {
    const publisher = await people();
    const school = await copier(publisher);
    await settle(school, publisher);
    school.takeDown();
    await publisher.savePeople([
      { id: 'ana', name: 'Ana' },
      { id: 'bea', name: 'Bea' },
    ]);
    await publisher.savePeople([{ id: 'ana', name: 'Ana María' }]);
    for (let attempt = 0; attempt < 4; attempt++) {
      await publisher.tick();
      clock.advance(10_000);
    }
    expect(await school.copy()).toEqual([]);
    school.bringUp();
    clock.advance(60_000);
    await settle(publisher, school);
    expect(await school.copy()).toEqual([
      { id: 'ana', name: 'Ana María', version: 2 },
      { id: 'bea', name: 'Bea', version: 1 },
    ]);
    expect(publisher.reporter.reported).toEqual([]);
  });

  it('processes a repeated event once', async () => {
    const publisher = await people();
    const school = await copier(publisher);
    await settle(school, publisher);
    await publisher.savePeople([{ id: 'ana', name: 'Ana' }]);
    await settle(publisher, school);
    expect(await school.applied()).toBe(1);
    // The publisher did not hear the acceptance and delivers the same batch again.
    await publisher.db.pool.query(
      'update event_exchange.publisher_subscription set accepted_up_to = 0, revision = revision + 1',
    );
    await settle(publisher, school);
    expect(await school.applied()).toBe(1);
    const { rows } = await publisher.db.pool.query(
      'select accepted_up_to from event_exchange.publisher_subscription',
    );
    expect(Number(rows[0].accepted_up_to)).toBe(1);
  });

  it('stops a queue that cannot be processed, reports it in the subscriber, skips nothing, and resumes by hand', async () => {
    const publisher = await people();
    const school = await copier(publisher);
    await settle(school, publisher);
    await publisher.savePeople([{ id: 'ana', name: 'Ana' }]);
    await publisher.tick();
    school.failHandlerWith = 'permanent';
    await school.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      clock.advance(wait);
      await school.tick();
    }
    expect(school.reporter.kinds()).toEqual(['processing-stopped']);
    expect(publisher.reporter.reported).toEqual([]);
    const status = await school.exchange.commandLine(['status']);
    expect(status.output).toContain('STOPPED');
    // It keeps receiving while stopped.
    await publisher.savePeople([{ id: 'bea', name: 'Bea' }]);
    await publisher.tick();
    school.failHandlerWith = undefined;
    const id = (await school.db.pool.query('select id from event_exchange.subscriber_subscription'))
      .rows[0].id;
    expect(await school.exchange.commandLine(['resume', id])).toMatchObject({ exitCode: 0 });
    await school.tick();
    expect((await school.copy()).map((row) => row.id)).toEqual(['ana', 'bea']);
  });
});

describe('subscribing', () => {
  it('takes the initial copy, activates, and then receives the changes', async () => {
    const publisher = await people();
    await publisher.savePeople(
      Array.from({ length: 120 }, (_, index) => ({
        id: `p${String(index).padStart(3, '0')}`,
        name: `P${index}`,
      })),
    );
    const school = await copier(publisher);
    await settle(school, publisher);
    expect(await school.copy()).toHaveLength(120);
    const status = await publisher.exchange.commandLine(['status']);
    expect(status.output).toMatch(/to school-web-application[\s\S]*state: active/);
    await publisher.savePeople([{ id: 'p000', name: 'Renamed' }]);
    await publisher.deletePerson('p001');
    await settle(publisher, school);
    const copy = await school.copy();
    expect(copy).toHaveLength(119);
    expect(copy[0]).toEqual({ id: 'p000', name: 'Renamed', version: 2 });
  });

  it('takes no initial copy when it only reacts: what was recorded before it is not processed, what comes after is', async () => {
    const publisher = await people();
    await publisher.savePeople([
      { id: 'ana', name: 'Ana' },
      { id: 'bea', name: 'Bea' },
    ]);
    const school = await startCopy(
      { issuer, clock, name: SCHOOL, publisherUrl: publisher.baseUrl },
      { initialCopy: false },
    );
    publisher.audiences[SCHOOL] = school.baseUrl;
    running.push(school);
    await settle(school, publisher);
    const status = await publisher.exchange.commandLine(['status']);
    expect(status.output).toMatch(/to school-web-application[\s\S]*state: active/);
    expect(await school.applied()).toBe(0);
    expect(await school.copy()).toEqual([]);
    await publisher.savePeople([
      { id: 'ana', name: 'Ana María' },
      { id: 'cris', name: 'Cris' },
    ]);
    await settle(publisher, school);
    expect(await school.applied()).toBe(2);
    expect(await school.copy()).toEqual([
      { id: 'ana', name: 'Ana María', version: 2 },
      { id: 'cris', name: 'Cris', version: 1 },
    ]);
  });

  it('delivers in batches of at most 100', async () => {
    const publisher = await people();
    const school = await copier(publisher);
    await settle(school, publisher);
    await publisher.savePeople(
      Array.from({ length: 250 }, (_, index) => ({ id: `p${index}`, name: `P${index}` })),
    );
    await publisher.tick();
    const { rows } = await school.db.pool.query(
      'select count(*)::int as count from event_exchange.received_event',
    );
    expect(rows[0].count).toBe(250);
    await settle(school);
    expect(await school.copy()).toHaveLength(250);
  });

  it('gives each subscriber the version it asked for, while the publisher emits both', async () => {
    const publisher = await people();
    const school = await copier(publisher, SCHOOL, ['person.changed.v1']);
    const library = await copier(publisher, LIBRARY, ['person.changed.v2']);
    await settle(school, library, publisher);
    await publisher.savePeople([{ id: 'ana', name: 'Ana Pérez' }], { withV2: true });
    await settle(publisher, school, library);
    expect(await school.copy()).toEqual([{ id: 'ana', name: 'Ana Pérez', version: 1 }]);
    expect(await library.copy()).toEqual([{ id: 'ana', name: 'Ana Pérez', version: 1 }]);
    const schoolTypes = await school.db.pool.query('select distinct type from applied');
    expect(schoolTypes.rows.map((row) => row.type)).toEqual(['person.changed.v1']);
  });

  it('accepts a field its schema does not know: an additive change within a version', async () => {
    const publisher = await people();
    const school = await copier(publisher);
    await settle(school, publisher);
    await publisher.db.database.transaction(async (client) => {
      await client.query("insert into person (id, name, version) values ('ana', 'Ana', 1)");
      const recorded = await publisher.exchange.publisher!.record(client, [
        {
          type: 'person.changed.v1',
          subject: 'ana',
          subjectVersion: 1,
          data: { id: 'ana', name: 'Ana', nickname: 'Anita' },
        },
      ]);
      if (recorded.isErr()) throw new Error(JSON.stringify(recorded.error));
    });
    await settle(publisher, school);
    expect(await school.copy()).toEqual([{ id: 'ana', name: 'Ana', version: 1 }]);
  });

  it('unsubscribes from the subscriber, with everything pending, on both sides, reporting what its inbox discarded', async () => {
    const publisher = await people();
    const school = await copier(publisher);
    await settle(school, publisher);
    await publisher.savePeople([{ id: 'ana', name: 'Ana' }]);
    await publisher.tick();
    const id = (await school.db.pool.query('select id from event_exchange.subscriber_subscription'))
      .rows[0].id;
    const { rows: received } = await school.db.pool.query(
      'select source, type, id, subject, position from event_exchange.received_event order by position',
    );
    expect(received.length).toBeGreaterThan(0);
    expect(await school.exchange.commandLine(['unsubscribe', id])).toMatchObject({ exitCode: 0 });
    expect(school.reporter.reported).toEqual([
      {
        kind: 'unprocessed-events-discarded',
        subscriptionId: id,
        publisher: PEOPLE,
        cause: { kind: 'unsubscribed' },
        count: received.length,
        events: received.map((row) => ({
          publisher: row.source,
          type: row.type,
          id: row.id,
          subject: row.subject,
          position: Number(row.position),
        })),
        truncated: false,
      },
    ]);
    for (const [application, table] of [
      [school, 'subscriber_subscription'],
      [school, 'received_event'],
      [publisher, 'publisher_subscription'],
    ] as const) {
      const { rows } = await application.db.pool.query(
        `select count(*)::int as count from event_exchange.${table}`,
      );
      expect(rows[0].count).toBe(0);
    }
  });

  it('lets a new application subscribe when the publisher only adds it to its list', async () => {
    const before = await people({ [SCHOOL]: ALL });
    const library = await copier(before, LIBRARY);
    await before.savePeople([{ id: 'ana', name: 'Ana' }]);
    await settle(library, before);
    expect(library.reporter.reported).toEqual([
      expect.objectContaining({ kind: 'subscription-refused', reason: 'not-authorized' }),
    ]);
    expect(await library.copy()).toEqual([]);
    // The publisher deploys with nothing changed but its list: same database, same address.
    await before.exchange.stop();
    const after = await startPeople(
      { issuer, clock },
      { allowList: { [SCHOOL]: ALL, [LIBRARY]: ALL }, db: before.db, http: before.http },
    );
    after.audiences[LIBRARY] = library.baseUrl;
    running.push(after);
    // The library goes on retrying on its own, and gets through.
    clock.advance(60 * 60 * 1000);
    await settle(library, after);
    expect(await library.copy()).toEqual([{ id: 'ana', name: 'Ana', version: 1 }]);
    await after.savePeople([{ id: 'bea', name: 'Bea' }]);
    await settle(after, library);
    expect((await library.copy()).map((row) => row.id)).toEqual(['ana', 'bea']);
  });
});

describe('taking a subscriber off the allow list (David, 2026-12-09)', () => {
  it('stops delivering to it, reports it, and resumes by hand once it is back on the list', async () => {
    const before = await people({ [SCHOOL]: ALL });
    const school = await copier(before);
    await settle(school, before);
    // The publisher deploys without the school on its list: same database, same address.
    await before.exchange.stop();
    const without = await startPeople(
      { issuer, clock },
      { allowList: {}, db: before.db, http: before.http },
    );
    without.audiences[SCHOOL] = school.baseUrl;
    await without.savePeople([{ id: 'ana', name: 'Ana' }]);
    await settle(without, school);
    expect(await school.copy()).toEqual([]);
    expect(without.reporter.kinds()).toEqual(['subscriber-no-longer-authorized']);
    const id = (await without.db.pool.query('select id from event_exchange.publisher_subscription'))
      .rows[0].id;
    expect(await without.exchange.commandLine(['resume', id])).toMatchObject({ exitCode: 1 });
    // And deploys again with the school back on it.
    await without.exchange.stop();
    const back = await startPeople(
      { issuer, clock },
      { allowList: { [SCHOOL]: ALL }, db: before.db, http: before.http },
    );
    back.audiences[SCHOOL] = school.baseUrl;
    running.push(back);
    expect(await back.exchange.commandLine(['resume', id])).toMatchObject({ exitCode: 0 });
    await settle(back, school);
    expect(await school.copy()).toEqual([{ id: 'ana', name: 'Ana', version: 1 }]);
  });
});

describe('an item of the dump that is not valid (David, 2026-12-09)', () => {
  it('is reported by the publisher at once, and the copy waits for it to be fixed', async () => {
    const publisher = await people({ [SCHOOL]: ALL });
    // A defect in the publisher's own data: an aggregate with no positive version.
    await publisher.db.pool.query(
      `insert into person (id, name, version) values ('ana', 'Ana', 0)`,
    );
    const school = await copier(publisher);
    await settle(school, publisher);
    expect(await school.copy()).toEqual([]);
    const id = (
      await publisher.db.pool.query('select id from event_exchange.publisher_subscription')
    ).rows[0].id;
    expect(publisher.reporter.reported).toEqual([
      {
        kind: 'invalid-dump-item',
        subscriptionId: id,
        subscriber: SCHOOL,
        type: 'person.changed.v1',
        item: { kind: 'no-positive-version', subject: 'ana' },
      },
    ]);
    expect(school.reporter.reported).toEqual([]);

    await publisher.db.pool.query(`update person set version = 1 where id = 'ana'`);
    clock.advance(60 * 60 * 1000);
    await settle(school, publisher);
    expect(await school.copy()).toEqual([{ id: 'ana', name: 'Ana', version: 1 }]);
    expect(publisher.reporter.kinds()).toEqual(['invalid-dump-item']);
  });
});

describe('two instances of one publisher', () => {
  it('never deliver at the same time', async () => {
    const first = await people();
    const school = await copier(first);
    await settle(school, first);
    const second = await startPeople(
      { issuer, clock },
      { allowList: { [SCHOOL]: ALL }, db: first.db },
    );
    second.audiences[SCHOOL] = school.baseUrl;
    running.push(second);
    await first.savePeople(
      Array.from({ length: 30 }, (_, index) => ({ id: `p${index}`, name: `P${index}` })),
    );
    const held = await Promise.all([
      first.exchange.runners.publisher!.tick(),
      second.exchange.runners.publisher!.tick(),
    ]);
    expect(held.map((outcome) => outcome._unsafeUnwrap()).filter(Boolean)).toHaveLength(1);
    // The other takes over only once the lease expires: one runner after another, never two at once.
    expect((await second.exchange.runners.publisher!.tick())._unsafeUnwrap()).toBe(
      held[1]!._unsafeUnwrap(),
    );
    await settle(school);
    expect(await school.applied()).toBe(30);
  });
});
