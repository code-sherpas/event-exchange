import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TRANSIENT_MAX_WAIT_MS } from '@code-sherpas/event-exchange';
import { ManualClock } from '@code-sherpas/event-exchange/testing';
import { startTestIssuer, type TestIssuer } from '../support/oauth-issuer.js';
import {
  PEOPLE,
  SCHOOL,
  clientOf,
  startCopy,
  startPeople,
  type Application,
  type PeopleApplication,
} from './applications.js';

/*
 * End to end, with Postgres: the runner's daily job deletes from the publisher's log an event
 * every subscription accepted once it is older than the retention, and never one still pending.
 */

const DAY = 24 * 60 * 60 * 1000;
const ALL = ['person.changed.v1', 'person.changed.v2', 'person.deleted.v1'];

let issuer: TestIssuer;
let clock: ManualClock;
let running: Application[];

beforeEach(async () => {
  issuer = await startTestIssuer({ clients: [PEOPLE, SCHOOL].map(clientOf), profile: 'auth0' });
  clock = new ManualClock(new Date());
  running = [];
});

afterEach(async () => {
  for (const application of running.reverse()) await application.stop();
  await issuer.close();
});

async function settle(...applications: Application[]) {
  for (let round = 0; round < 6; round++)
    for (const application of applications) await application.tick();
}

async function loggedSubjects(application: PeopleApplication): Promise<string[]> {
  const { rows } = await application.db.pool.query(
    'select subject from event_exchange.published_event order by position',
  );
  return rows.map((row: { subject: string }) => row.subject);
}

describe('retention', () => {
  it.each([
    { retention: 'left out, 30 days', retentionMs: undefined, periodMs: 30 * DAY },
    { retention: 'two days', retentionMs: 2 * DAY, periodMs: 2 * DAY },
  ])(
    'with a retention of $retention, the daily job deletes what every subscriber accepted once past it, and keeps what is pending',
    async ({ retentionMs, periodMs }) => {
      const publisher = await startPeople(
        { issuer, clock },
        { allowList: { [SCHOOL]: ALL }, ...(retentionMs === undefined ? {} : { retentionMs }) },
      );
      running.push(publisher);
      const school = await startCopy({
        issuer,
        clock,
        name: SCHOOL,
        publisherUrl: publisher.baseUrl,
      });
      publisher.audiences[SCHOOL] = school.baseUrl;
      running.push(school);
      await settle(school, publisher);
      await publisher.savePeople([{ id: 'ana', name: 'Ana' }]);
      await settle(publisher, school);
      school.takeDown();
      await publisher.savePeople([{ id: 'bea', name: 'Bea' }]);
      await publisher.tick();

      // At the retention exactly, the job runs and keeps both.
      clock.advance(periodMs);
      await publisher.tick();
      expect(await loggedSubjects(publisher)).toEqual(['ana', 'bea']);

      // Its next run, a day later, deletes the one every subscriber accepted.
      clock.advance(DAY);
      await publisher.tick();
      expect(await loggedSubjects(publisher)).toEqual(['bea']);

      // The pending one stays, however long the subscriber takes.
      clock.advance(400 * DAY);
      await publisher.tick();
      expect(await loggedSubjects(publisher)).toEqual(['bea']);

      // Once accepted, the next run deletes it.
      school.bringUp();
      // Past the longest wait between retries, so the queue tries again.
      clock.advance(TRANSIENT_MAX_WAIT_MS);
      await settle(publisher, school);
      expect((await school.copy()).map((person) => person.id)).toEqual(['ana', 'bea']);
      clock.advance(DAY);
      await publisher.tick();
      expect(await loggedSubjects(publisher)).toEqual([]);
    },
  );
});
