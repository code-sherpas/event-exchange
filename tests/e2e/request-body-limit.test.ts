import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PERMANENT_WAITS_MS } from '@code-sherpas/event-exchange';
import { ManualClock } from '@code-sherpas/event-exchange/testing';
import { startTestIssuer, type TestIssuer } from '../support/oauth-issuer.js';
import {
  PEOPLE,
  SCHOOL,
  clientOf,
  startCopy,
  startPeople,
  type Application,
} from './applications.js';

/*
 * End to end, over HTTP with real tokens: a subscriber that reads bodies only up to its
 * limit (David, 2026-12-09) refuses a larger delivery with 413, and the publisher's queue
 * stops with that reason, because retrying cannot fix it.
 */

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

describe('a delivery larger than the subscriber accepts', () => {
  it('is refused with 413, and the publisher stops its queue with that reason, reports it and shows it', async () => {
    const people = await startPeople(
      { issuer, clock },
      { allowList: { [SCHOOL]: ['person.changed.v1'] } },
    );
    running.push(people);
    const school = await startCopy(
      { issuer, clock, name: SCHOOL, publisherUrl: people.baseUrl },
      { types: ['person.changed.v1'], maxRequestBodyBytes: 4096 },
    );
    people.audiences[SCHOOL] = school.baseUrl;
    running.push(school);
    for (let round = 0; round < 4; round++) {
      await school.tick();
      await people.tick();
    }

    await people.savePeople([{ id: 'ana', name: 'Ana' }]);
    await people.tick();
    await school.tick();
    expect(await school.copy()).toEqual([{ id: 'ana', name: 'Ana', version: 1 }]);

    // One aggregate whose state alone is larger than the subscriber's limit.
    await people.savePeople([{ id: 'bea', name: 'b'.repeat(5000) }]);
    await people.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      clock.advance(wait);
      await people.tick();
    }

    const reason =
      'refused with 413 body-too-large: the body is larger than the 4096 bytes this application accepts (maxRequestBodyBytes)';
    expect(people.reporter.reported).toEqual([
      expect.objectContaining({ kind: 'delivery-stopped', subscriber: SCHOOL, lastError: reason }),
    ]);
    const status = await people.exchange.commandLine(['status']);
    expect(status.output).toContain('STOPPED');
    expect(status.output).toContain(`last error: ${reason}`);
    // Nothing was skipped: the event waits, and the subscriber reports nothing of its own.
    await school.tick();
    expect(await school.copy()).toEqual([{ id: 'ana', name: 'Ana', version: 1 }]);
    expect(school.reporter.reported).toEqual([]);
  });
});
