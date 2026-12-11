import { errAsync, okAsync, type ResultAsync } from 'neverthrow';
import { z } from 'zod';
import { createEventExchange, type EventExchange } from '../exchange.js';
import type { DumpReader, EventToRecord } from '../publisher.js';
import type { AvailabilitySignal, AvailabilitySignalFailure, ReportedFailure } from '../ports.js';
import type { Availability } from '../availability.js';
import type { StandardSchemaV1 } from '../schema.js';
import { handle, type HandlerFailure, type SubscribedEventType } from '../subscriber.js';
import {
  InMemoryNetwork,
  ManualClock,
  MemoryLeaseStore,
  MemoryPublisherStore,
  MemorySubscriberStore,
  MemoryTransaction,
  RecordingReporter,
  testCallerIdentifier,
  testCredentials,
} from '../testing/index.js';

/*
 * Two applications wired through an in-memory network: a publisher of people and a
 * subscriber that keeps a copy. Everything is real but the storage, the network and the
 * clock, which are in memory so each cell of the state tables can be driven by hand.
 */

export const PUBLISHER = 'people-web-service';
export const SUBSCRIBER = 'school-web-application';
export const OUTSIDER = 'outsider-worker';
export const PUBLISHER_URL = 'https://people.test/event-exchange';
export const SUBSCRIBER_URL = 'https://school.test/event-exchange';

export const personChanged = z.object({ id: z.string(), name: z.string() });
export const personDeleted = z.object({ id: z.string(), version: z.number() });
export const PERSON_CHANGED = 'person.changed.v1';
export const PERSON_DELETED = 'person.deleted.v1';

export type Person = z.infer<typeof personChanged>;

/** A value a validator refuses and, like many, writes into its message: personal data. */
export const REFUSED_VALUE = 'ana.secret@example.com';

function quoteTheRefusedValue(issue: { readonly input?: unknown }): string {
  return `${JSON.stringify(issue.input)} is not a name`;
}

/** `person.changed.v1` with a validator that writes the value it refused into its message. */
export const personChangedQuotingTheValue: z.ZodType<Person> = z.object({
  id: z.string(),
  name: z.string({ error: quoteTheRefusedValue }),
});

/** `person.changed.v1` with a validator that throws, with the value in what it throws. */
export const personChangedThrowingWithTheValue: StandardSchemaV1<unknown, Person> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: function throwWithTheValue(value) {
      throw new Error(`cannot validate ${JSON.stringify(value)}`);
    },
  },
};

/**
 * The same, stricter about names: an email is not one. A subscriber that has it refuses what
 * a publisher with `personChanged` records, and says so with the value.
 */
export const personChangedRefusingEmailsQuotingThem: z.ZodType<Person> = z.object({
  id: z.string(),
  name: z.string({ error: quoteTheRefusedValue }).refine(
    function isNotAnEmail(name) {
      return !name.includes('@');
    },
    { error: quoteTheRefusedValue },
  ),
});

/** What error tracking threw, or rejected with, when it failed. */
export const REPORTER_THREW = new Error('error tracking is down');
export const REPORTER_REJECTED = new Error('error tracking rejected the failure');

/** Error tracking that is down: records what it is handed, then throws. */
export class ThrowingReporter extends RecordingReporter {
  override report(failure: ReportedFailure): void {
    super.report(failure);
    throw REPORTER_THREW;
  }
}

/** Error tracking whose `report` is `async`: records what it is handed, then rejects. */
export class RejectingReporter extends RecordingReporter {
  override async report(failure: ReportedFailure): Promise<void> {
    super.report(failure);
    throw REPORTER_REJECTED;
  }
}

/** How the applications' error tracking behaves: it records, or it fails after recording. */
export type ErrorTracking = 'records' | 'throws' | 'rejects';

function reporterThat(errorTracking: ErrorTracking): RecordingReporter {
  switch (errorTracking) {
    case 'records':
      return new RecordingReporter();
    case 'throws':
      return new ThrowingReporter();
    case 'rejects':
      return new RejectingReporter();
  }
}

/** The publisher's own data: people with their version. */
export class People {
  readonly byId = new Map<string, { person: Person; version: number }>();

  save(transaction: MemoryTransaction, person: Person): EventToRecord {
    const version = (this.byId.get(person.id)?.version ?? 0) + 1;
    transaction.afterCommit(() => this.byId.set(person.id, { person, version }));
    return { type: PERSON_CHANGED, subject: person.id, subjectVersion: version, data: person };
  }

  delete(transaction: MemoryTransaction, id: string): EventToRecord {
    const version = (this.byId.get(id)?.version ?? 0) + 1;
    transaction.afterCommit(() => this.byId.delete(id));
    return { type: PERSON_DELETED, subject: id, subjectVersion: version, data: { id, version } };
  }

  /** When set, the dump cannot read the current state. */
  readFails = false;
  /** When set, called before each page the dump reads: to make it slow, for instance. */
  beforeEachPage: (() => void) | undefined;

  /**
   * Puts an aggregate in the publisher's data as it should never be — no id, no positive
   * version, or data its schema refuses — so the dump reads it as it is.
   */
  corrupt(stored: { readonly person: unknown; readonly version: number }): void {
    const person = stored.person as Person;
    this.byId.set(person.id, { person, version: stored.version });
  }

  readonly dump: DumpReader = ({ cursor, limit }) => {
    this.beforeEachPage?.();
    if (this.readFails)
      return errAsync({ kind: 'dump-read-failure', cause: new Error('the database is down') });
    const all = [...this.byId.values()].sort((a, b) => a.person.id.localeCompare(b.person.id));
    const after = cursor === null ? all : all.filter(({ person }) => person.id > cursor);
    const page = after.slice(0, limit);
    const last = page[page.length - 1];
    return okAsync({
      items: page.map(({ person, version }) => ({
        subject: person.id,
        subjectVersion: version,
        data: person,
      })),
      nextCursor: after.length > limit && last !== undefined ? last.person.id : null,
    });
  };
}

/** The subscriber's copy, with the version rule. */
export class Copy {
  readonly byId = new Map<string, { person: Person; version: number }>();
  /** Versions of deletions seen, so a late change does not bring someone back. */
  readonly applied: Array<{ type: string; subject: string; version: number }> = [];
  /** When set, the handler fails with it, or throws: what it is given, or an error of its own. */
  failWith: HandlerFailure | 'throw' | { readonly throws: unknown } | undefined;

  readonly changed: SubscribedEventType<MemoryTransaction>;

  constructor(changedSchema: z.ZodType<Person> = personChanged) {
    this.changed = handle<MemoryTransaction, z.ZodType<Person>>(
      PERSON_CHANGED,
      changedSchema,
      (state, transaction) => {
        const failure = this.fail();
        if (failure !== undefined) return failure;
        transaction.afterCommit(() => {
          this.applied.push({
            type: state.type,
            subject: state.subject,
            version: state.subjectVersion,
          });
          const held = this.byId.get(state.subject);
          if (held === undefined || state.subjectVersion > held.version)
            this.byId.set(state.subject, { person: state.data, version: state.subjectVersion });
        });
        return okAsync(undefined);
      },
    );
  }

  private fail(): ResultAsync<void, HandlerFailure> | undefined {
    if (this.failWith === undefined) return undefined;
    if (this.failWith === 'throw') throw new Error('the handler exploded');
    if ('throws' in this.failWith) throw this.failWith.throws;
    return errAsync(this.failWith);
  }

  readonly deleted = handle<MemoryTransaction, typeof personDeleted>(
    PERSON_DELETED,
    personDeleted,
    (state, transaction) => {
      const failure = this.fail();
      if (failure !== undefined) return failure;
      transaction.afterCommit(() => {
        this.applied.push({
          type: state.type,
          subject: state.subject,
          version: state.subjectVersion,
        });
        const held = this.byId.get(state.subject);
        if (held !== undefined && state.subjectVersion > held.version)
          this.byId.delete(state.subject);
      });
      return okAsync(undefined);
    },
  );
}

/** Where an application's availability goes, as a heartbeat would receive it. */
export class Signals implements AvailabilitySignal {
  readonly given: Availability[] = [];
  /** How the heartbeat answers: left alone, it takes every signal. */
  answer: 'takes it' | AvailabilitySignalFailure = 'takes it';

  signal(availability: Availability) {
    this.given.push(availability);
    return this.answer === 'takes it' ? okAsync(undefined) : errAsync(this.answer);
  }

  last(): Availability | undefined {
    return this.given[this.given.length - 1];
  }
}

export interface World {
  readonly clock: ManualClock;
  readonly network: InMemoryNetwork;
  readonly publisherReporter: RecordingReporter;
  readonly subscriberReporter: RecordingReporter;
  readonly publisherStore: MemoryPublisherStore;
  readonly subscriberStore: MemorySubscriberStore;
  readonly people: People;
  readonly copy: Copy;
  /** What each application signalled, when the world was created with `signals`. */
  readonly publisherSignals: Signals;
  readonly subscriberSignals: Signals;
  readonly publisher: EventExchange<MemoryTransaction>;
  /** The subscriber now running: `restartSubscriber` replaces it. */
  readonly subscriber: EventExchange<MemoryTransaction>;
  /**
   * The subscriber stops and starts again with the same database, declaring its
   * subscription anew: with or without the initial copy.
   */
  restartSubscriber(options: { readonly initialCopy?: boolean }): void;
  /** Saves people in one transaction of the publisher, recording their events last. */
  savePeople(...people: Person[]): Promise<void>;
  deletePerson(id: string): Promise<void>;
  /** One pass of each runner, the subscriber's first: subscribe, deliver, process. */
  pass(): Promise<void>;
  /** Passes until nothing changes, up to `limit`. */
  settle(limit?: number): Promise<void>;
  subscriptionId(): string;
}

export function createWorld(
  options: {
    /** The publisher's retention: left out, the default. */
    readonly retentionMs?: number;
    readonly allowList?: Readonly<Record<string, readonly string[]>>;
    readonly subscribedTypes?: readonly string[];
    /** The subscriber's declaration: left out, it takes the initial copy. */
    readonly initialCopy?: boolean;
    /** Both applications' error tracking: left out, it records. */
    readonly errorTracking?: ErrorTracking;
    /** Whether both applications signal their availability: left out, neither does. */
    readonly signals?: boolean;
    /** The schema of `person.changed.v1` each application validates with: `personChanged` when left out. */
    readonly personChangedSchema?: {
      readonly publisher?: StandardSchemaV1<unknown, Person>;
      readonly subscriber?: z.ZodType<Person>;
    };
  } = {},
): World {
  const clock = new ManualClock();
  const network = new InMemoryNetwork();
  const publisherReporter = reporterThat(options.errorTracking ?? 'records');
  const subscriberReporter = reporterThat(options.errorTracking ?? 'records');
  const publisherStore = new MemoryPublisherStore();
  const subscriberStore = new MemorySubscriberStore();
  const people = new People();
  const copy = new Copy(options.personChangedSchema?.subscriber);
  const known = [PUBLISHER, SUBSCRIBER, OUTSIDER];
  const publisherSignals = new Signals();
  const subscriberSignals = new Signals();

  const publisher = createEventExchange<MemoryTransaction>({
    application: PUBLISHER,
    basePath: '/event-exchange',
    callerIdentifier: testCallerIdentifier(known),
    credentials: testCredentials(PUBLISHER),
    reporter: publisherReporter,
    leases: new MemoryLeaseStore(),
    ...(options.signals === true ? { availability: publisherSignals } : {}),
    clock,
    fetch: network.fetch,
    publisher: {
      eventTypes: [
        {
          type: PERSON_CHANGED,
          schema: options.personChangedSchema?.publisher ?? personChanged,
          dump: people.dump,
        },
        { type: PERSON_DELETED, schema: personDeleted },
      ],
      allowList: options.allowList ?? { [SUBSCRIBER]: [PERSON_CHANGED, PERSON_DELETED] },
      store: publisherStore,
      ...(options.retentionMs === undefined ? {} : { retentionMs: options.retentionMs }),
    },
  })._unsafeUnwrap();

  const subscribedTypes = options.subscribedTypes ?? [PERSON_CHANGED, PERSON_DELETED];
  function startSubscriber(initialCopy: boolean | undefined): EventExchange<MemoryTransaction> {
    return createEventExchange<MemoryTransaction>({
      application: SUBSCRIBER,
      basePath: '/event-exchange',
      callerIdentifier: testCallerIdentifier(known),
      credentials: testCredentials(SUBSCRIBER),
      reporter: subscriberReporter,
      leases: new MemoryLeaseStore(),
      ...(options.signals === true ? { availability: subscriberSignals } : {}),
      clock,
      fetch: network.fetch,
      subscriber: {
        baseUrl: SUBSCRIBER_URL,
        publishers: { [PUBLISHER]: PUBLISHER_URL },
        subscriptions: [
          {
            publisher: PUBLISHER,
            eventTypes: [copy.changed, copy.deleted].filter((declared) =>
              subscribedTypes.includes(declared.type),
            ),
            ...(initialCopy === undefined ? {} : { initialCopy }),
          },
        ],
        store: subscriberStore,
      },
    })._unsafeUnwrap();
  }
  let subscriber = startSubscriber(options.initialCopy);

  network.register(PUBLISHER_URL, publisher.handleRequest);
  network.register(SUBSCRIBER_URL, subscriber.handleRequest);

  async function inPublisherTransaction(
    produce: (transaction: MemoryTransaction) => EventToRecord[],
  ) {
    const own = publisher.publisher;
    if (own === undefined) throw new Error('no publisher');
    const result = await publisherStore.transaction((transaction) =>
      own.record(transaction, produce(transaction)),
    );
    if (result.isErr()) throw new Error(`recording failed: ${JSON.stringify(result.error)}`);
  }

  async function pass() {
    await subscriber.runners.subscriber?.tick();
    await publisher.runners.publisher?.tick();
    await subscriber.runners.subscriber?.tick();
  }

  return {
    clock,
    network,
    publisherReporter,
    subscriberReporter,
    publisherStore,
    subscriberStore,
    people,
    copy,
    publisherSignals,
    subscriberSignals,
    publisher,
    get subscriber() {
      return subscriber;
    },
    restartSubscriber({ initialCopy }) {
      subscriber = startSubscriber(initialCopy);
      network.register(SUBSCRIBER_URL, subscriber.handleRequest);
    },
    savePeople: (...saved) =>
      inPublisherTransaction((transaction) =>
        saved.map((person) => people.save(transaction, person)),
      ),
    deletePerson: (id) => inPublisherTransaction((transaction) => [people.delete(transaction, id)]),
    pass,
    async settle(limit = 10) {
      for (let round = 0; round < limit; round++) await pass();
    },
    subscriptionId() {
      const [only] = publisherStore.subscriptions.keys();
      if (only === undefined) throw new Error('no subscription yet');
      return only;
    },
  };
}
