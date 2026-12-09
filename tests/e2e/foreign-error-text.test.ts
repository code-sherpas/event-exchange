import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LONG_FAILURE_MS, PERMANENT_WAITS_MS } from '@code-sherpas/event-exchange';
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
  type CopyApplication,
  type PeopleApplication,
} from './applications.js';

/*
 * What Postgres says when it fails can quote a value, and an application's handler can throw
 * what Postgres said: the subscriber keeps and reports the class of the error and its SQLSTATE,
 * never its text, and hands the error itself only to its own reporter, apart from the failure
 * it reports. The cells «What an error the library did not make leaves» of docs/state-model.md,
 * against a real Postgres.
 */

/** A person's email, the value Postgres quotes. */
const EMAIL = 'ana.secret@example.com';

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

async function publisherAndCopy(
  failedWrites: 'declared' | 'not-expected',
): Promise<{ publisher: PeopleApplication; school: CopyApplication }> {
  const publisher = await startPeople(
    { issuer, clock },
    { allowList: { [SCHOOL]: ['person.changed.v1'] } },
  );
  running.push(publisher);
  const school = await startCopy(
    { issuer, clock, name: SCHOOL, publisherUrl: publisher.baseUrl },
    { types: ['person.changed.v1'], failedWrites },
  );
  publisher.audiences[SCHOOL] = school.baseUrl;
  running.push(school);
  for (let round = 0; round < 4; round++) {
    await school.tick();
    await publisher.tick();
  }
  return { publisher, school };
}

/** Everything the subscriber keeps and shows about its queue: `status`, as an operator reads it. */
async function statusOf(school: CopyApplication): Promise<string> {
  const status = await school.exchange.commandLine(['status']);
  expect(status.exitCode).toBe(0);
  return status.output;
}

describe('a handler that throws what Postgres said, quoting the value', () => {
  async function arranged() {
    const { publisher, school } = await publisherAndCopy('not-expected');
    // A bug of the application: it writes the name where an id goes, and does not expect
    // the write to fail, so `invalid input syntax for type uuid: "…"` escapes its handler.
    await school.db.pool.query('alter table person_copy alter column name type uuid using null');
    await publisher.savePeople([{ id: 'ana', name: EMAIL }]);
    await publisher.tick();
    return { publisher, school };
  }

  it('keeps the class of the error and its SQLSTATE as the last error, and not the value', async () => {
    const { school } = await arranged();
    await school.tick();

    const status = await statusOf(school);
    expect(status).toContain(
      'last error: the handler of person.changed.v1 failed unexpectedly: DatabaseError, code 22P02',
    );
    expect(status).not.toContain(EMAIL);
  });

  it('reports the stopped queue without the value, and hands the error to its own reporter apart', async () => {
    const { school } = await arranged();
    await school.tick();
    for (const wait of PERMANENT_WAITS_MS) {
      clock.advance(wait);
      await school.tick();
    }

    expect(school.reporter.reported).toEqual([
      expect.objectContaining({
        kind: 'processing-stopped',
        lastError:
          'the handler of person.changed.v1 failed unexpectedly: DatabaseError, code 22P02',
      }),
    ]);
    expect(JSON.stringify(school.reporter.reported)).not.toContain(EMAIL);
    expect(await statusOf(school)).not.toContain(EMAIL);
    // The application's own channel: the error as Postgres raised it, value included.
    expect(school.reporter.origins).toEqual([
      {
        error: expect.objectContaining({ code: '22P02', message: expect.stringContaining(EMAIL) }),
      },
    ]);
  });
});

describe('a store that fails on commit with what Postgres said, quoting the value', () => {
  async function arranged() {
    const { publisher, school } = await publisherAndCopy('declared');
    // The application's own rule, checked when the transaction commits — the one the library
    // opened to process the event — and raised with the value, as such triggers often are.
    await school.db.pool.query(`
      create function refuse_an_email_as_name() returns trigger language plpgsql as $$
      begin
        if new.name like '%@%' then
          raise exception 'the name % is an email', new.name using errcode = 'unique_violation';
        end if;
        return new;
      end $$;
      create constraint trigger no_email_as_name after insert or update on person_copy
        deferrable initially deferred for each row execute function refuse_an_email_as_name();`);
    await publisher.savePeople([{ id: 'ana', name: EMAIL }]);
    await publisher.tick();
    return { publisher, school };
  }

  it('keeps the operation, the class of the error and its SQLSTATE as the last error, and not the value', async () => {
    const { school } = await arranged();
    await school.tick();

    const status = await statusOf(school);
    expect(status).toContain(
      'last error: the store failed to run a transaction: DatabaseError, code 23505',
    );
    expect(status).not.toContain(EMAIL);
  });

  it('reports an hour of it without the value', async () => {
    const { school } = await arranged();
    await school.tick();
    clock.advance(LONG_FAILURE_MS);
    await school.tick();

    expect(school.reporter.reported).toEqual([
      expect.objectContaining({
        kind: 'processing-failing-for-an-hour',
        lastError: 'the store failed to run a transaction: DatabaseError, code 23505',
      }),
    ]);
    expect(JSON.stringify(school.reporter.reported)).not.toContain(EMAIL);
    expect(await statusOf(school)).not.toContain(EMAIL);
  });
});
