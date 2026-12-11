import type { ResultAsync } from 'neverthrow';
import type { Availability } from './availability.js';
import type { EventEnvelope, LoggedEvent } from './events.js';
import type { ErrorSummary } from './foreign-errors.js';
import type { SchemaViolationWhere } from './schema.js';
import type { PublisherSubscription, SubscriberSubscription } from './subscriptions.js';

/*
 * The interfaces the library needs and does not implement. Each application hands
 * them in: storage from `@code-sherpas/event-exchange-postgres`, credentials and caller
 * identification from `@code-sherpas/event-exchange-oauth2`, the failure reporter
 * from its own error tracking, and the availability signal from
 * `@code-sherpas/event-exchange-heartbeat`.
 */

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** A new UUIDv4. */
  uuid(): string;
}

/**
 * Anything the storage could not do. The library treats it as transient: it retries.
 *
 * `cause` is what the storage threw, as it was. It can quote a value — what Postgres says
 * often does — so the library never writes it into a text it keeps, sends or reports: a last
 * error, `status` and a `ReportedFailure` carry the operation, the class of the error and its
 * code (`DatabaseError, code 23505`). The error itself reaches the application only where the
 * failure is returned to its own code, and as the `origin` of a report (see `FailureReporter`).
 */
export type StoreFailure = {
  readonly kind: 'store-failure';
  readonly operation: string;
  readonly cause: unknown;
};

// ---------------------------------------------------------------- authentication

export type CredentialFailure =
  /** The credential provider did not answer: transient. */
  | { readonly kind: 'provider-unavailable'; readonly message: string }
  /** The provider refused this application's own credentials: it will not fix itself. */
  | { readonly kind: 'credentials-rejected'; readonly message: string };

/** The credential this application presents when it calls `application`. */
export interface CredentialProvider {
  /** The value of the `Authorization` header, opaque to the library. */
  authorizationFor(application: string): ResultAsync<string, CredentialFailure>;
  /**
   * Forgets the credential for `application`, because it refused it: the next call asks
   * for a new one instead of sending the refused one again until it expires.
   */
  forget(application: string): ResultAsync<void, never>;
}

export type CallerRejectionReason =
  | 'missing-credentials'
  | 'malformed-token'
  | 'invalid-token'
  | 'expired-token'
  | 'wrong-audience'
  | 'person-token'
  | 'unknown-application';

export type CallerRejection =
  | { readonly kind: 'rejected'; readonly reason: CallerRejectionReason; readonly message: string }
  /** The verifier could not check the token, for instance its keys could not be fetched. */
  | { readonly kind: 'verifier-unavailable'; readonly message: string };

/** Who is calling: the name of an application, or why the call is refused. */
export interface CallerIdentifier {
  identify(authorization: string | undefined): ResultAsync<string, CallerRejection>;
}

// ---------------------------------------------------------------- failure reporting

/**
 * What is wrong with an item the publisher's own dump read, named without its content: the
 * aggregate's data never leaves in a report, only which aggregate and which rule it broke.
 */
export type InvalidDumpItem =
  /** The item has no subject, so not even the aggregate can be named. */
  | { readonly kind: 'no-subject' }
  /** The aggregate's version is not a positive whole number. */
  | { readonly kind: 'no-positive-version'; readonly subject: string }
  /**
   * Its data does not satisfy the schema of its type: where, by the paths of the fields that
   * fail, never with what the validator said, which may quote the value it refused.
   */
  | {
      readonly kind: 'does-not-satisfy-schema';
      readonly subject: string;
      readonly subjectVersion: number;
      readonly where: SchemaViolationWhere;
    };

/**
 * The failures the library reports to the application's error tracking. Each is one
 * that nobody recovers from without a person, or one that has lasted long enough to
 * need one. A retry that recovers is never reported.
 */
export type ReportedFailure =
  | {
      readonly kind: 'delivery-stopped';
      readonly subscriptionId: string;
      readonly subscriber: string;
      readonly lastError: string;
    }
  | {
      readonly kind: 'delivery-failing-for-an-hour';
      readonly subscriptionId: string;
      readonly subscriber: string;
      readonly failingSince: Date;
      readonly lastError: string;
    }
  | {
      readonly kind: 'processing-stopped';
      readonly subscriptionId: string;
      readonly publisher: string;
      readonly position: number;
      readonly lastError: string;
    }
  | {
      readonly kind: 'processing-failing-for-an-hour';
      readonly subscriptionId: string;
      readonly publisher: string;
      readonly failingSince: Date;
      readonly lastError: string;
    }
  | {
      readonly kind: 'initial-copy-stuck';
      readonly subscriptionId: string;
      readonly subscriber: string;
      readonly since: Date;
    }
  | {
      readonly kind: 'subscription-refused';
      readonly publisher: string;
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly kind: 'subscribing-failing-for-an-hour';
      readonly publisher: string;
      readonly failingSince: Date;
      readonly lastError: string;
    }
  | {
      /** The publisher's allow list no longer gives the subscriber these types: delivery stopped. */
      readonly kind: 'subscriber-no-longer-authorized';
      readonly subscriptionId: string;
      readonly subscriber: string;
      readonly types: readonly string[];
    }
  | {
      /**
       * An item of the publisher's own dump is not valid, so the subscriber's initial copy
       * cannot go past it until the publisher fixes the aggregate or its dump. Reported by
       * the publisher once for each request of a page that fails on it.
       */
      readonly kind: 'invalid-dump-item';
      readonly subscriptionId: string;
      readonly subscriber: string;
      /** The type the subscriber asked for, with the major version it asked for: `user.changed.v1`. */
      readonly type: string;
      readonly item: InvalidDumpItem;
    }
  | {
      readonly kind: 'credentials-rejected';
      readonly towards: string;
      readonly message: string;
    }
  | {
      /**
       * The availability signal could not be given: refused — a URL that is wrong or no longer
       * exists — reported at once; not answering, reported after an hour. Once per streak.
       */
      readonly kind: 'availability-signal-failing';
      readonly failingSince: Date;
      readonly lastError: string;
    }
  | {
      readonly kind: 'runner-failing-for-an-hour';
      readonly role: 'publisher' | 'subscriber';
      readonly failingSince: Date;
      readonly lastError: string;
    }
  | {
      /**
       * A request reached `nodeListener` and was answered with a 500 — or its connection
       * closed, when the headers had already gone — because of a defect, not because of
       * anything the caller sent: the `Request` could not be built from what Node accepted
       * (`request-not-built`), or the handler threw or rejected instead of answering, or its
       * answer could not be written (`handler-failed`). Reported once per request. It carries
       * where the request was going and why it failed, never its body nor its headers, nor the
       * message of what was thrown: when the handler failed, what it threw is the report's
       * `origin`.
       */
      readonly kind: 'request-failed';
      readonly reason: 'request-not-built' | 'handler-failed';
      readonly method: string;
      /** The path the request named, without its query string. */
      readonly path: string;
      /** Whether the answer's headers had already gone, so the connection was closed instead. */
      readonly headersSent: boolean;
      /** The class of what was thrown or rejected, and its code, without its message. */
      readonly error: ErrorSummary;
    }
  | {
      /**
       * A subscription was replaced by another one for its publisher, or unsubscribed, with
       * events in its inbox that were never processed: they were discarded with it, so a
       * reaction never produced their effect. Reported once, after the deletion committed,
       * and only when the inbox was not empty. It opens no alert: there is no condition that
       * could clear, so an alert could never resolve itself.
       */
      readonly kind: 'unprocessed-events-discarded';
      readonly subscriptionId: string;
      readonly publisher: string;
      readonly cause: DiscardCause;
      /** How many events were discarded: always the whole number, even when `events` is cut. */
      readonly count: number;
      /**
       * The first of them in order of position, at most `MAX_DISCARDED_EVENTS_REPORTED`, so the
       * report fits what an error tracker keeps.
       */
      readonly events: readonly DiscardedEvent[];
      /** Whether `events` names fewer than `count`: the rest were discarded unnamed. */
      readonly truncated: boolean;
    };

/** Why a subscription's inbox was discarded. */
export type DiscardCause =
  /** Another subscription for the same publisher was stored in its place: `by` is its id. */
  | { readonly kind: 'replaced'; readonly by: string }
  /** It was unsubscribed. */
  | { readonly kind: 'unsubscribed' };

/** What a deleted inbox held: how many events, and the first of them in order of position. */
export interface DiscardedInbox {
  readonly count: number;
  readonly first: readonly DiscardedEvent[];
}

/** An event a subscription had received and not processed: which one, never its data. */
export interface DiscardedEvent {
  readonly publisher: string;
  readonly type: string;
  readonly id: string;
  readonly subject: string;
  readonly position: number;
}

/**
 * The error a reported failure came from, when it is one the library did not make and has it at
 * hand: what the storage threw, what an application's handler threw or rejected with, what the
 * request handler threw. As it was — its message, its stack and whatever else it carries, such
 * as Postgres's `detail` — so it can quote a value, personal data included. It is for the
 * application's own diagnosis: the library keeps none of it and sends it nowhere else.
 */
export interface FailureOrigin {
  readonly error: unknown;
}

/**
 * The application's error tracking. It may be `async`; the library does not wait for it. A
 * reporter that throws, or rejects, stops nothing: the failure, and what it threw, go to
 * standard error instead — never the `origin`.
 *
 * `failure` names what failed without quoting any value: it can go to error tracking as it
 * is. `origin`, when there is one, is the error the failure came from, as it was: it can
 * quote values, so it goes only where the application may keep them, or nowhere.
 */
export interface FailureReporter {
  report(failure: ReportedFailure, origin?: FailureOrigin): void;
}

// ---------------------------------------------------------------- availability

export type AvailabilitySignalFailure =
  /** No answer, a timeout, a server error: the next signal tries again. */
  | { readonly kind: 'unreachable'; readonly message: string }
  /** It answered with a refusal: the signal is misconfigured, and retrying will not fix it. */
  | { readonly kind: 'refused'; readonly status: number; readonly message: string };

/**
 * Tells the outside world whether this application's event exchange needs a person. The
 * library calls it about once a minute from the one instance that runs its runners, with the
 * whole availability every time: an implementation keeps nothing between calls. A situation
 * that is no longer in the availability has cleared, and whoever watches the signal closes
 * the alert for it. Not calling it for long enough — the application or its runner down —
 * is itself a reason to alert, for whoever watches.
 */
export interface AvailabilitySignal {
  signal(availability: Availability): ResultAsync<void, AvailabilitySignalFailure>;
}

// ---------------------------------------------------------------- storage

export type EventToAppend = Omit<LoggedEvent, 'position'>;

export type SaveOutcome = 'saved' | 'not-found' | 'changed-meanwhile';

export interface PublisherStore<Transaction> {
  /**
   * Appends the events to the log inside the caller's transaction, in order. Takes the
   * log's transaction-scoped lock before asking for positions, so positions commit in
   * the order they were given.
   */
  appendEvents(
    transaction: Transaction,
    events: readonly EventToAppend[],
  ): ResultAsync<readonly LoggedEvent[], StoreFailure>;
  /** The highest position committed, or 0. */
  highestPosition(): ResultAsync<number, StoreFailure>;
  /** Events after `position` of the given types, in order of position. */
  readEventsAfter(
    position: number,
    types: readonly string[],
    limit: number,
  ): ResultAsync<readonly LoggedEvent[], StoreFailure>;
  countEventsAfter(
    position: number,
    types: readonly string[],
  ): ResultAsync<{ readonly count: number; readonly oldest: Date | undefined }, StoreFailure>;
  /**
   * Deletes the events recorded before `cutoff` that every subscription receiving their
   * type has accepted. Returns how many it deleted.
   */
  deleteDeliveredEventsRecordedBefore(cutoff: Date): ResultAsync<number, StoreFailure>;

  findSubscriptionById(id: string): ResultAsync<PublisherSubscription | undefined, StoreFailure>;
  findSubscriptionBySubscriber(
    subscriber: string,
  ): ResultAsync<PublisherSubscription | undefined, StoreFailure>;
  listSubscriptions(): ResultAsync<readonly PublisherSubscription[], StoreFailure>;
  /** Inserts it, unless the subscriber already has one. */
  insertSubscription(
    subscription: PublisherSubscription,
  ): ResultAsync<'inserted' | 'subscriber-already-subscribed', StoreFailure>;
  /** Saves it only if nobody saved it since `revision - 1`; its `revision` is the new one. */
  saveSubscription(subscription: PublisherSubscription): ResultAsync<SaveOutcome, StoreFailure>;
  deleteSubscription(id: string): ResultAsync<'deleted' | 'not-found', StoreFailure>;
}

export interface InboxSummary {
  readonly count: number;
  readonly oldest: Date | undefined;
}

export interface SubscriberStore<Transaction> {
  /** Runs `work` in one transaction, committed when it returns ok and rolled back when it returns err. */
  transaction<T, E>(
    work: (transaction: Transaction) => ResultAsync<T, E>,
  ): ResultAsync<T, E | StoreFailure>;

  findSubscriptionByPublisher(
    publisher: string,
  ): ResultAsync<SubscriberSubscription | undefined, StoreFailure>;
  findSubscriptionById(id: string): ResultAsync<SubscriberSubscription | undefined, StoreFailure>;
  listSubscriptions(): ResultAsync<readonly SubscriberSubscription[], StoreFailure>;
  /**
   * Inserts it, replacing whatever this publisher had, with its inbox, in one transaction.
   * Returns what it replaced and what that inbox still held — how many, and the first
   * `namedAtMost` in order of position — so they are not lost unseen: nothing can be
   * received into it between reading them and deleting them.
   */
  replaceSubscription(
    subscription: SubscriberSubscription,
    namedAtMost: number,
  ): ResultAsync<
    | { readonly kind: 'inserted' }
    | {
        readonly kind: 'replaced';
        readonly replacedId: string;
        readonly discarded: DiscardedInbox;
      },
    StoreFailure
  >;
  saveSubscription(subscription: SubscriberSubscription): ResultAsync<SaveOutcome, StoreFailure>;
  /**
   * Deletes it with its inbox, in one transaction, returning what that inbox still held: how
   * many, and the first `namedAtMost` in order of position.
   */
  deleteSubscription(
    id: string,
    namedAtMost: number,
  ): ResultAsync<
    | { readonly kind: 'deleted'; readonly discarded: DiscardedInbox }
    | { readonly kind: 'not-found' },
    StoreFailure
  >;

  /**
   * Stores, in one transaction, the events whose position is greater than the last one
   * received, and moves that mark to the greatest position in the batch.
   */
  receiveEvents(
    subscriptionId: string,
    events: readonly LoggedEvent[],
  ): ResultAsync<
    | { readonly kind: 'received'; readonly acceptedUpTo: number }
    | { readonly kind: 'unknown-subscription' },
    StoreFailure
  >;
  oldestInboxEvent(
    transaction: Transaction,
    subscriptionId: string,
  ): ResultAsync<LoggedEvent | undefined, StoreFailure>;
  deleteInboxEvent(
    transaction: Transaction,
    subscriptionId: string,
    position: number,
  ): ResultAsync<void, StoreFailure>;
  inboxSummary(subscriptionId: string): ResultAsync<InboxSummary, StoreFailure>;
}

/**
 * Whether this instance still holds the runner's lease, renewing it when it is due. A pass
 * that takes long — many batches, an initial copy of many pages — asks before each batch
 * or page, and stops as soon as the answer is no: another instance has taken over.
 */
export interface LeaseGuard {
  stillHeld(): ResultAsync<boolean, StoreFailure>;
}

export interface LeaseStore {
  /** Takes or renews the lease `name` for `holder` until `until`, if it is free, expired or already theirs. */
  acquire(name: string, holder: string, until: Date, now: Date): ResultAsync<boolean, StoreFailure>;
  release(name: string, holder: string): ResultAsync<void, StoreFailure>;
  /** Claims the job `name` if it last ran before `notRunSince`; true when this caller should run it. */
  claimPeriodicJob(name: string, now: Date, notRunSince: Date): ResultAsync<boolean, StoreFailure>;
}

// ---------------------------------------------------------------- the other side

export type CallFailure =
  /** No answer, a timeout, a server error: transient. */
  | { readonly kind: 'unreachable'; readonly message: string }
  /** The other application answered with a refusal: permanent. */
  | {
      readonly kind: 'refused';
      readonly status: number;
      readonly code: string;
      readonly message: string;
    }
  /** It refused this application's credentials, or the provider did. */
  | { readonly kind: 'credentials-rejected'; readonly message: string };

export type SubscriptionState = 'initial-copy' | 'active' | 'stopped';

export interface DumpPage {
  readonly items: readonly DumpItem[];
  readonly nextCursor: string | null;
}

export interface DumpItem {
  readonly subject: string;
  readonly subjectVersion: number;
  readonly data: unknown;
}

/** What a subscriber asks of a publisher. */
export interface PublisherClient {
  subscribe(
    publisher: string,
    request: { readonly types: readonly string[]; readonly deliveryUrl: string },
  ): ResultAsync<
    { readonly id: string; readonly state: SubscriptionState; readonly created: boolean },
    CallFailure
  >;
  unsubscribe(
    publisher: string,
    subscriptionId: string,
  ): ResultAsync<'deleted' | 'not-found', CallFailure>;
  dumpPage(
    publisher: string,
    request: {
      readonly subscriptionId: string;
      readonly type: string;
      readonly cursor: string | null;
      readonly limit: number;
    },
  ): ResultAsync<DumpPage, CallFailure>;
  activate(publisher: string, subscriptionId: string): ResultAsync<void, CallFailure>;
}

/** What a publisher asks of a subscriber. */
export interface SubscriberClient {
  deliver(
    target: { readonly subscriber: string; readonly deliveryUrl: string },
    batch: { readonly subscriptionId: string; readonly events: readonly EventEnvelope[] },
  ): ResultAsync<{ readonly acceptedUpTo: number }, CallFailure>;
}
