import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PERMANENT_WAITS_MS } from '@code-sherpas/event-exchange';
import { ManualClock } from '@code-sherpas/event-exchange/testing';
import { createHeartbeatSignal } from '@code-sherpas/event-exchange-heartbeat';
import { startTestIssuer, type TestIssuer } from '../support/oauth-issuer.js';
import { startTestHeartbeat, type TestHeartbeat } from '../support/heartbeat.js';
import {
  LIBRARY,
  PEOPLE,
  SCHOOL,
  clientOf,
  startCopy,
  startPeople,
  type Application,
} from './applications.js';

/*
 * End to end, the guarantee that was missing (decision 19, as changed by David on
 * 2026-12-11): a queue that stops reaches the application's heartbeat as a failure, which
 * opens an incident, and once it is resumed and moves the next signal resolves it. Real
 * Postgres, real HTTP, real OAuth tokens, and a heartbeat that keeps an incident the way
 * Better Stack's are documented to.
 */

const ALL = ['person.changed.v1', 'person.changed.v2', 'person.deleted.v1'];
const MINUTE = 60 * 1000;

let issuer: TestIssuer;
let clock: ManualClock;
let heartbeat: TestHeartbeat;
let running: Application[];

beforeEach(async () => {
  issuer = await startTestIssuer({
    clients: [PEOPLE, SCHOOL, LIBRARY].map(clientOf),
    profile: 'auth0',
  });
  heartbeat = await startTestHeartbeat();
  clock = new ManualClock(new Date());
  running = [];
});

afterEach(async () => {
  for (const application of running.reverse()) await application.stop();
  await heartbeat.close();
  await issuer.close();
});

async function publisherAndSchool() {
  const publisher = await startPeople({ issuer, clock }, { allowList: { [SCHOOL]: ALL } });
  running.push(publisher);
  const school = await startCopy(
    { issuer, clock, name: SCHOOL, publisherUrl: publisher.baseUrl },
    { availability: createHeartbeatSignal({ url: heartbeat.url })._unsafeUnwrap() },
  );
  publisher.audiences[SCHOOL] = school.baseUrl;
  running.push(school);
  for (let round = 0; round < 6; round++) {
    await school.tick();
    await publisher.tick();
  }
  return { publisher, school };
}

/** A minute later, a pass of the school's runner: the one that signals. */
async function aMinuteLater(school: Application) {
  clock.advance(MINUTE);
  await school.tick();
}

describe('the availability signal', () => {
  it('opens an incident when a queue stops, and resolves it once the queue is resumed and moves', async () => {
    const { publisher, school } = await publisherAndSchool();
    expect(heartbeat.requests.map((request) => request.method)).toEqual(['GET']);
    expect(heartbeat.openIncident).toBeUndefined();

    await publisher.savePeople([{ id: 'ana', name: 'Ana' }]);
    await publisher.tick();
    school.failHandlerWith = 'permanent';
    await school.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      clock.advance(wait);
      await school.tick();
    }
    // Retrying for thirty minutes opened nothing; stopping does, at the next signal.
    expect(heartbeat.incidentsOpened).toBe(0);
    await aMinuteLater(school);
    expect(heartbeat.incidentsOpened).toBe(1);
    expect(heartbeat.openIncident).toContain(`${SCHOOL}: its event exchange needs a person (1)`);
    expect(heartbeat.openIncident).toContain('a queue stopped: the processing of subscription');
    expect(heartbeat.openIncident).toContain(`from ${PEOPLE}`);

    // It stays open, one incident, while the queue is stopped.
    await aMinuteLater(school);
    expect(heartbeat.incidentsOpened).toBe(1);
    expect(heartbeat.openIncident).toBeDefined();

    school.failHandlerWith = undefined;
    const id = (await school.db.pool.query('select id from event_exchange.subscriber_subscription'))
      .rows[0].id;
    expect(await school.exchange.commandLine(['resume', id])).toMatchObject({ exitCode: 0 });
    await school.tick();
    await aMinuteLater(school);
    expect(heartbeat.openIncident).toBeUndefined();
    expect(heartbeat.incidentsResolved).toBe(1);
  });

  it('opens a test incident from the command line, which the running application resolves at its next signal', async () => {
    const { school } = await publisherAndSchool();
    const before = heartbeat.requests.length;
    const outcome = await school.exchange.commandLine(['test-alert']);
    expect(outcome.exitCode).toBe(0);
    expect(heartbeat.requests.slice(before).map((request) => request.method)).toEqual(['POST']);
    expect(heartbeat.openIncident).toContain('a test alert, asked for from the command line');
    await aMinuteLater(school);
    expect(heartbeat.requests.slice(before).map((request) => request.method)).toEqual([
      'POST',
      'GET',
    ]);
    expect(heartbeat.incidentsOpened).toBe(1);
    expect(heartbeat.incidentsResolved).toBe(1);
    expect(heartbeat.openIncident).toBeUndefined();
  });
});
