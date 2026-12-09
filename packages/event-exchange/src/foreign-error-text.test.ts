import { afterEach, describe, expect, it, vi } from 'vitest';
import { errAsync } from 'neverthrow';
import { toEnvelope, type LoggedEvent } from './events.js';
import {
  MAX_GATHERED_ERRORS,
  describeError,
  redactError,
  summarizeError,
} from './foreign-errors.js';
import type { FailureOrigin, ReportedFailure, StoreFailure } from './ports.js';
import { report } from './reporting.js';
import { createRunner } from './runner.js';
import { LONG_FAILURE_MS, PERMANENT_WAITS_MS } from './subscriptions.js';
import { ManualClock, MemoryLeaseStore, RecordingReporter } from './testing/index.js';
import { PERSON_CHANGED, PUBLISHER, createWorld, type World } from './__tests__/world.js';

/*
 * An error the library did not make — what the storage threw, what an application's handler
 * threw — can quote a value, and the value can be personal data. What the library keeps as a
 * last error, shows in `status` and reports carries its class and its code, never its text;
 * the error itself goes to the application's reporter only, as the report's origin. The cells
 * «What an error the library did not make leaves» of docs/state-model.md; against a real
 * Postgres, tests/e2e/foreign-error-text.test.ts.
 */

/** A person's email, the value an error quotes. */
const EMAIL = 'ana.secret@example.com';

/** What Postgres's client throws: its class, its SQLSTATE, and a message and a detail that quote the value. */
class DatabaseError extends Error {
  readonly code = '23505';
  readonly detail = `Key (email)=(${EMAIL}) already exists.`;
  constructor() {
    super(`duplicate key value violates unique constraint "person_email_key": ${EMAIL}`);
    this.name = 'error';
  }
}

describe('what is kept of an error the library did not make', () => {
  class PrismaClientKnownRequestError extends Error {
    readonly code = 'P2002';
  }
  class WithAValueForCode extends Error {
    readonly code = EMAIL;
  }
  class WithANumberForCode extends Error {
    readonly code = 404;
  }

  it.each([
    ['a Postgres error', new DatabaseError(), { className: 'DatabaseError', code: '23505' }],
    [
      'an ORM error',
      new PrismaClientKnownRequestError(EMAIL),
      { className: 'PrismaClientKnownRequestError', code: 'P2002' },
    ],
    ['an error without a code', new TypeError(EMAIL), { className: 'TypeError' }],
    [
      'an error whose code is not one',
      new WithAValueForCode(EMAIL),
      { className: 'WithAValueForCode' },
    ],
    // A number can be an id: it is not taken for a code.
    [
      'an error whose code is a number',
      new WithANumberForCode(),
      { className: 'WithANumberForCode' },
    ],
    [
      'an error that throws when it is read',
      new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error(EMAIL);
          },
        },
      ),
      { className: 'unreadable' },
    ],
    ['a string', EMAIL, { className: 'string' }],
    ['nothing', undefined, { className: 'undefined' }],
    ['null', null, { className: 'null' }],
    ['an object without a prototype', Object.create(null) as unknown, { className: 'Object' }],
    [
      'a plain object quoting the value',
      { message: EMAIL, code: '23505' },
      { className: 'Object', code: '23505' },
    ],
  ])('of %s is its class and its code, never what it says', (_what, error, summary) => {
    expect(summarizeError(error)).toEqual(summary);
    expect(describeError(error)).not.toContain(EMAIL);
  });

  it('reads as the class and the code', () => {
    expect(describeError(new DatabaseError())).toBe('DatabaseError, code 23505');
    expect(describeError(new TypeError(EMAIL))).toBe('TypeError');
  });
});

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

function event(position: number, subject: string): LoggedEvent {
  return {
    id: crypto.randomUUID(),
    source: PUBLISHER,
    type: PERSON_CHANGED,
    subject,
    subjectVersion: position,
    time: new Date('2026-12-08T10:00:00.000Z'),
    position,
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    data: { id: subject, name: EMAIL },
  };
}

/** A subscriber with one event of Ana's in its inbox, not yet processed. */
async function withAnEventInTheInbox(): Promise<World> {
  const world = createWorld();
  await world.settle();
  const delivered = await own(world).receive(PUBLISHER, {
    subscription: local(world).id,
    events: [toEnvelope(event(1, 'ana'))],
  });
  expect(delivered._unsafeUnwrap().isOk()).toBe(true);
  return world;
}

/** What the subscriber's `status` shows, as an operator reads it. */
async function status(world: World): Promise<string> {
  const shown = await world.subscriber.commandLine(['status']);
  expect(shown.exitCode).toBe(0);
  return shown.output;
}

async function tick(world: World): Promise<void> {
  await world.subscriber.runners.subscriber?.tick();
}

describe('processing, when the handler throws an error that quotes the event', () => {
  const thrown = new DatabaseError();

  async function stopped(): Promise<World> {
    const world = await withAnEventInTheInbox();
    world.copy.failWith = { throws: thrown };
    await tick(world);
    for (const wait of PERMANENT_WAITS_MS) {
      world.clock.advance(wait);
      await tick(world);
    }
    return world;
  }

  it('keeps its class and code as the last error, and status shows nothing else', async () => {
    const world = await withAnEventInTheInbox();
    world.copy.failWith = { throws: thrown };
    await tick(world);

    expect(local(world).processing).toMatchObject({
      kind: 'running',
      health: {
        kind: 'retrying',
        lastError: `the handler of ${PERSON_CHANGED} failed unexpectedly: DatabaseError, code 23505`,
      },
    });
    expect(await status(world)).not.toContain(EMAIL);
  });

  it('reports the stopped queue without it, and hands the error to the reporter apart', async () => {
    const world = await stopped();

    expect(world.subscriberReporter.reported).toEqual([
      expect.objectContaining({
        kind: 'processing-stopped',
        lastError: `the handler of ${PERSON_CHANGED} failed unexpectedly: DatabaseError, code 23505`,
      }),
    ]);
    expect(JSON.stringify(world.subscriberReporter.reported)).not.toContain(EMAIL);
    expect(await status(world)).not.toContain(EMAIL);
    expect(world.subscriberReporter.origins).toEqual([{ error: thrown }]);
  });
});

/**
 * The subscriber's database fails each transaction it runs — the commit, say — with `cause`,
 * while everything else it does still works.
 */
function transactionsFailWith(world: World, cause: unknown): void {
  const store = world.subscriberStore;
  Object.assign(store, {
    transaction: function failingTransaction() {
      return errAsync<never, StoreFailure>({
        kind: 'store-failure',
        operation: 'run a transaction',
        cause,
      });
    },
  });
}

describe('processing, when the store fails with an error that quotes a value', () => {
  it('keeps the operation, the class and the code as the last error, and reports an hour of it without it', async () => {
    const world = await withAnEventInTheInbox();
    transactionsFailWith(world, new DatabaseError());
    await tick(world);
    const lastError = 'the store failed to run a transaction: DatabaseError, code 23505';
    expect(local(world).processing).toMatchObject({ health: { lastError } });
    expect(await status(world)).toContain(`last error: ${lastError}`);

    world.clock.advance(LONG_FAILURE_MS);
    await tick(world);

    expect(world.subscriberReporter.reported).toEqual([
      expect.objectContaining({ kind: 'processing-failing-for-an-hour', lastError }),
    ]);
    expect(JSON.stringify(world.subscriberReporter.reported)).not.toContain(EMAIL);
    expect(await status(world)).not.toContain(EMAIL);
    // It is reported from what was kept, an hour after the error: the report has no origin.
    expect(world.subscriberReporter.origins).toEqual([undefined]);
  });
});

describe('subscribing, when the handler throws on the initial copy with an error that quotes it', () => {
  it('keeps its class and code as the last error, and reports an hour of it without it, the error apart', async () => {
    const world = createWorld();
    await world.savePeople({ id: 'ana', name: EMAIL });
    const thrown = new DatabaseError();
    world.copy.failWith = { throws: thrown };
    await world.pass();

    const lastError = `the handler of ${PERSON_CHANGED} failed unexpectedly: DatabaseError, code 23505`;
    expect(own(world).subscribingStates().get(PUBLISHER)).toMatchObject({
      kind: 'pending',
      lastError,
    });

    world.clock.advance(LONG_FAILURE_MS);
    await world.pass();
    expect(world.subscriberReporter.reported).toEqual([
      expect.objectContaining({ kind: 'subscribing-failing-for-an-hour', lastError }),
    ]);
    expect(JSON.stringify(world.subscriberReporter.reported)).not.toContain(EMAIL);
    expect(world.subscriberReporter.origins).toEqual([{ error: thrown }]);
  });
});

describe('a runner whose store fails with an error that quotes a value', () => {
  it('reports an hour of it with the operation, the class and the code, the error apart', async () => {
    const clock = new ManualClock();
    const reporter = new RecordingReporter();
    const cause = new DatabaseError();
    const down: StoreFailure = { kind: 'store-failure', operation: 'list subscriptions', cause };
    const runner = createRunner({
      role: 'subscriber',
      leases: new MemoryLeaseStore(),
      clock,
      reporter,
      steps: [
        function failingStep() {
          return errAsync(down);
        },
      ],
    });

    await runner.tick();
    clock.advance(LONG_FAILURE_MS);
    await runner.tick();

    expect(reporter.reported).toEqual([
      expect.objectContaining({
        kind: 'runner-failing-for-an-hour',
        lastError: 'the store failed to list subscriptions: DatabaseError, code 23505',
      }),
    ]);
    expect(JSON.stringify(reporter.reported)).not.toContain(EMAIL);
    expect(reporter.origins).toEqual([{ error: cause }]);
  });
});

describe('the command line, when the database fails with an error that quotes a value', () => {
  it('says which operation failed, with the class and the code, and not the value', async () => {
    const world = createWorld();
    await world.settle();
    world.subscriberStore.outage.start(new DatabaseError());

    const shown = await world.subscriber.commandLine(['status']);

    expect(shown).toEqual({
      exitCode: 1,
      output: 'the database failed to list subscriptions: DatabaseError, code 23505',
    });
  });
});

describe('a failure the handler declares', () => {
  it('is kept and reported with the reason it wrote, which is the application’s to keep free of values', async () => {
    const world = await withAnEventInTheInbox();
    world.copy.failWith = { kind: 'permanent', reason: 'the copy of this person cannot be stored' };
    await tick(world);
    expect(local(world).processing).toMatchObject({
      health: { lastError: 'the copy of this person cannot be stored' },
    });
  });
});

describe('subscribing, when the store fails with an error that quotes a value', () => {
  it('keeps the operation, the class and the code as the last error, and reports an hour of it without it, the error apart', async () => {
    const world = createWorld({ initialCopy: false });
    const cause = new DatabaseError();
    world.subscriberStore.outage.start(cause);
    await world.pass();

    const lastError = 'the store failed to find a subscription: DatabaseError, code 23505';
    expect(own(world).subscribingStates().get(PUBLISHER)).toMatchObject({
      kind: 'pending',
      lastError,
    });

    world.clock.advance(LONG_FAILURE_MS);
    await world.subscriber.subscriber?.ensureSubscribed();
    expect(world.subscriberReporter.reported).toEqual([
      expect.objectContaining({ kind: 'subscribing-failing-for-an-hour', lastError }),
    ]);
    expect(JSON.stringify(world.subscriberReporter.reported)).not.toContain(EMAIL);
    expect(world.subscriberReporter.origins).toEqual([{ error: cause }]);
  });
});

describe('a reporter that fails with an error quoting the origin it was handed', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends to standard error the failure and the class of what it threw, never its text nor the origin', async () => {
    const standardError = vi.spyOn(console, 'error').mockImplementation(function swallow() {
      return undefined;
    });
    const failure: ReportedFailure = {
      kind: 'runner-failing-for-an-hour',
      role: 'subscriber',
      failingSince: new Date('2026-12-08T10:00:00.000Z'),
      lastError: 'the store failed to list subscriptions: DatabaseError, code 23505',
    };
    function echoingTheOrigin(_failure: ReportedFailure, origin?: FailureOrigin): void {
      throw new Error(`could not send ${String((origin?.error as Error).message)}`);
    }

    report({ report: echoingTheOrigin }, failure, { error: new DatabaseError() });

    await vi.waitFor(function reachesStandardError() {
      expect(standardError).toHaveBeenCalledWith(
        'event-exchange: the failure reporter failed on',
        failure,
        'Error',
      );
    });
    expect(JSON.stringify(standardError.mock.calls)).not.toContain(EMAIL);
  });
});

describe('what error tracking may receive of the origin', () => {
  function serialized(error: unknown): string {
    return JSON.stringify(redactError(error));
  }

  it('is the class, the code and the frames of its stack, without the message nor the first line', () => {
    const error = new DatabaseError();
    const redacted = redactError(error);

    expect(redacted).toMatchObject({ className: 'DatabaseError', code: '23505' });
    expect(redacted.frames.length).toBeGreaterThan(0);
    for (const frame of redacted.frames) expect(frame).toMatch(/^at /);
    expect(error.stack?.split('\n')[0]).toContain(EMAIL);
    expect(serialized(error)).not.toContain(EMAIL);
    expect(serialized(error)).not.toContain('duplicate key');
    expect(JSON.parse(serialized(error))).toEqual(redacted);
  });

  it('leaves out every line of a message that spans several', () => {
    const error = new Error(`the person:\n  email ${EMAIL}\n  at home`);
    expect(error.stack).toContain(EMAIL);
    expect(serialized(error)).not.toContain(EMAIL);
    expect(serialized(error)).not.toContain('at home');
  });

  it.each([
    ['with a position', `the person\n    at ${EMAIL}:1:2`],
    ['ending in a time', `the person\nat ${EMAIL} 2026-12-09T10:30:00`],
    ['naming an anonymous place', `the person\n  at ${EMAIL} (<anonymous>)`],
    ['naming an index', `the person\n  at ${EMAIL} (index 3)`],
  ])('leaves out a line of the message that has the shape of a frame, %s', (_shape, message) => {
    const error = new Error(message);
    expect(serialized(error)).not.toContain(EMAIL);
    expect(redactError(error).frames.length).toBeGreaterThan(0);
  });

  it('leaves out a function name or a location that does not read as one', () => {
    const named = {
      [EMAIL]() {
        throw new Error('no');
      },
    };
    let thrown: unknown;
    try {
      named[EMAIL]();
    } catch (error) {
      thrown = error;
    }
    expect(String((thrown as Error).stack)).toContain(EMAIL);
    expect(serialized(thrown)).not.toContain(EMAIL);
    expect(redactError(thrown).frames[0]).toMatch(/^at <redacted> \(/);

    const located = new Error('no');
    Object.defineProperty(located, 'stack', {
      value: `Error: no\n    at fn (file:///app/x.js?email=${EMAIL}:1:2)\n    at data:text/javascript,${EMAIL}:1:2`,
    });
    expect(redactError(located).frames).toEqual(['at fn (<redacted>)', 'at <redacted>']);
  });

  it('does the same with its cause, and the cause of its cause', () => {
    const error = new Error('could not keep the person', {
      cause: new Error('the write failed', { cause: new DatabaseError() }),
    });
    const redacted = redactError(error);

    expect(redacted).toMatchObject({
      className: 'Error',
      cause: { className: 'Error', cause: { className: 'DatabaseError', code: '23505' } },
    });
    expect(redacted.cause?.cause?.frames.length).toBeGreaterThan(0);
    expect(serialized(error)).not.toContain(EMAIL);
  });

  it('does the same with each error an AggregateError gathers, whose messages repeat', () => {
    const error = new AggregateError(
      [new DatabaseError(), new TypeError(`no ${EMAIL}`)],
      `two failures: ${EMAIL}; no ${EMAIL}`,
    );
    const redacted = redactError(error);

    expect(redacted.errors).toEqual([
      expect.objectContaining({ className: 'DatabaseError', code: '23505' }),
      expect.objectContaining({ className: 'TypeError' }),
    ]);
    expect(serialized(error)).not.toContain(EMAIL);
  });

  it('is only the class and the code when there is no stack', () => {
    const withoutStack = new DatabaseError();
    Object.defineProperty(withoutStack, 'stack', { value: undefined });
    expect(redactError(withoutStack)).toEqual({
      className: 'DatabaseError',
      code: '23505',
      frames: [],
    });
    expect(redactError(EMAIL)).toEqual({ className: 'string', frames: [] });
    expect(serialized({ message: EMAIL, cause: EMAIL })).not.toContain(EMAIL);
  });

  it('ends on a chain of causes that loops', () => {
    const first = new Error(EMAIL);
    const second = new Error(EMAIL, { cause: first });
    Object.assign(first, { cause: second });
    expect(serialized(first)).not.toContain(EMAIL);
  });

  it('keeps at most MAX_GATHERED_ERRORS gathered errors, saying how many it left out', () => {
    const error = new AggregateError(
      Array.from({ length: MAX_GATHERED_ERRORS + 5 }, () => new DatabaseError()),
      EMAIL,
    );
    const redacted = redactError(error);
    expect(redacted.errors).toHaveLength(MAX_GATHERED_ERRORS);
    expect(redacted.omittedErrors).toBe(5);
  });

  it.each([
    [
      'its prototype cannot be read',
      new Proxy(new Error(EMAIL), {
        getPrototypeOf() {
          throw new Error(EMAIL);
        },
      }),
    ],
    [
      'it gathers a revoked proxy',
      (() => {
        const { proxy, revoke } = Proxy.revocable<unknown[]>([], {});
        revoke();
        const error = new AggregateError([], EMAIL);
        Object.defineProperty(error, 'errors', { value: proxy });
        return error;
      })(),
    ],
  ])('never throws when %s', (_situation, hostile) => {
    expect(() => redactError(hostile)).not.toThrow();
    expect(serialized(hostile)).not.toContain(EMAIL);
  });

  it('never throws on an error that throws when it is read', () => {
    const hostile = new Proxy(new Error(EMAIL), {
      get() {
        throw new Error(EMAIL);
      },
    });
    expect(() => redactError(hostile)).not.toThrow();
    expect(serialized(hostile)).not.toContain(EMAIL);
  });
});
