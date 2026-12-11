import { ResultAsync, err, errAsync, ok, okAsync, type Result } from 'neverthrow';
import { MAX_BATCH_SIZE, toEnvelope, type LoggedEvent } from './events.js';
import { isApplicationName, isEventTypeName, sameTypes } from './names.js';
import type {
  Clock,
  DumpItem,
  DumpPage,
  EventToAppend,
  FailureReporter,
  IdGenerator,
  InvalidDumpItem,
  LeaseGuard,
  PublisherStore,
  StoreFailure,
  SubscriberClient,
  SubscriptionState,
} from './ports.js';
import { validateAgainstSchema, type SchemaViolation, type StandardSchemaV1 } from './schema.js';
import {
  STALE_INITIAL_COPY_MS,
  afterFailure,
  isDue,
  longFailureDue,
  markLongFailureReported,
  type FailureClass,
  type PublisherSubscription,
} from './subscriptions.js';
import { currentTraceparent } from './trace.js';
import { noLeaseRequired, systemClock, randomIds } from './defaults.js';
import { report } from './reporting.js';
import {
  CredentialRejections,
  publisherSituations,
  type AvailabilitySituation,
} from './availability.js';

export type DumpReadFailure = { readonly kind: 'dump-read-failure'; readonly cause: unknown };

/** Reads the current state of every aggregate of one type, a page at a time. */
export type DumpReader = (page: {
  readonly cursor: string | null;
  readonly limit: number;
}) => ResultAsync<DumpPage, DumpReadFailure>;

export interface PublishedEventType {
  /** With its major version: `user.changed.v1`. */
  readonly type: string;
  /** The schema of `data`, from the publisher's events package. */
  readonly schema: StandardSchemaV1;
  /**
   * Reads the current state for a new subscription's initial copy. Left out for a type
   * that describes no state of its own, such as a deletion: its dump is empty.
   */
  readonly dump?: DumpReader;
}

export interface PublisherConfig<Transaction> {
  /** This application's name, as Application Type Names gives it. */
  readonly application: string;
  readonly eventTypes: readonly PublishedEventType[];
  /** Which application may receive which types. Anything else is refused. */
  readonly allowList: Readonly<Record<string, readonly string[]>>;
  readonly store: PublisherStore<Transaction>;
  readonly subscriberClient: SubscriberClient;
  readonly reporter: FailureReporter;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  /** Events per delivery, from 1 to {@link MAX_BATCH_SIZE}. */
  readonly batchSize?: number;
  /**
   * Accept subscribers that receive over plain HTTP. Only for tests and local development:
   * events carry personal data and every delivery carries a token.
   */
  readonly allowHttpDeliveryUrls?: boolean;
  /**
   * How long, in milliseconds, an event is kept once every subscription of its type has
   * accepted it, counted from when it was recorded: a positive whole number,
   * {@link DEFAULT_RETENTION_MS} (30 days) when left out, at most {@link MAX_RETENTION_MS}. It is how long the content of an event
   * a subscriber discarded can still be recovered from this log, and how long the personal data
   * events carry lives here.
   */
  readonly retentionMs?: number;
}

export type ConfigurationError = {
  readonly kind: 'invalid-configuration';
  readonly problems: readonly string[];
};

/** What a business operation records, as the last step of its transaction. */
export interface EventToRecord {
  readonly type: string;
  /** The id of the aggregate. */
  readonly subject: string;
  /** The aggregate's version after the change. */
  readonly subjectVersion: number;
  /** The whole state of the aggregate; for a deletion, its id and version. */
  readonly data: unknown;
}

export type RecordFailure =
  | { readonly kind: 'unknown-event-type'; readonly type: string }
  | { readonly kind: 'invalid-event'; readonly type: string; readonly problem: string }
  | SchemaViolation
  | StoreFailure;

export type SubscribeRefusal =
  | { readonly kind: 'invalid-request'; readonly problem: string }
  | { readonly kind: 'unknown-type'; readonly types: readonly string[] }
  | { readonly kind: 'not-authorized'; readonly types: readonly string[] }
  | { readonly kind: 'different-types'; readonly existing: readonly string[] };

export type SubscribeOutcome = {
  readonly created: boolean;
  readonly id: string;
  readonly state: SubscriptionState;
};

export type OwnSubscriptionRefusal =
  { readonly kind: 'subscription-not-found' } | { readonly kind: 'not-your-subscription' };

export type DumpRefusal =
  | OwnSubscriptionRefusal
  | { readonly kind: 'not-authorized'; readonly types: readonly string[] }
  | { readonly kind: 'not-in-initial-copy' }
  | { readonly kind: 'type-not-in-subscription'; readonly type: string }
  | { readonly kind: 'invalid-request'; readonly problem: string };

export type DumpFailure =
  | DumpReadFailure
  | {
      readonly kind: 'invalid-dump-item';
      readonly type: string;
      /**
       * Which aggregate and which rule, without its content nor what the validator said: what
       * the publisher reports, and all the subscriber is told.
       */
      readonly item: InvalidDumpItem;
    };

export type ActivateRefusal =
  | OwnSubscriptionRefusal
  | { readonly kind: 'not-authorized'; readonly types: readonly string[] }
  | { readonly kind: 'subscription-stopped' };

export interface PublisherSubscriptionReport {
  readonly subscription: PublisherSubscription;
  readonly pending: number;
  readonly oldestPending: Date | undefined;
}

export type RetiredTypeStillSubscribed = {
  readonly kind: 'retired-type-still-subscribed';
  readonly type: string;
  readonly subscribers: readonly string[];
};

export interface Publisher<Transaction> {
  readonly application: string;
  /**
   * Records the events in the caller's transaction. Call it last, once, with every event
   * the operation produced: nothing is sent until the transaction commits.
   */
  record(
    transaction: Transaction,
    events: readonly EventToRecord[],
  ): ResultAsync<void, RecordFailure>;
  /** Called after each successful record, so the runner of this instance wakes up. */
  onRecorded(listener: () => void): void;

  subscribe(
    caller: string,
    request: { readonly types: readonly string[]; readonly deliveryUrl: string },
  ): ResultAsync<Result<SubscribeOutcome, SubscribeRefusal>, StoreFailure>;
  unsubscribeFor(
    caller: string,
    id: string,
  ): ResultAsync<Result<void, OwnSubscriptionRefusal>, StoreFailure>;
  dumpPage(
    caller: string,
    request: {
      readonly subscriptionId: string;
      readonly type: string;
      readonly cursor: string | null;
      readonly limit: number;
    },
  ): ResultAsync<Result<DumpPage, DumpRefusal>, StoreFailure | DumpFailure>;
  activate(caller: string, id: string): ResultAsync<Result<void, ActivateRefusal>, StoreFailure>;

  /** One pass of delivery to every subscription that is due. The runner calls it. */
  deliverPending(lease?: LeaseGuard): ResultAsync<void, StoreFailure>;
  /** Deletes delivered events older than the retention. */
  deleteDeliveredEvents(): ResultAsync<number, StoreFailure>;

  /** Refuses to go on while a type no longer published still has subscriptions. */
  checkNoRetiredTypeIsSubscribed(): ResultAsync<void, RetiredTypeStillSubscribed | StoreFailure>;
  status(): ResultAsync<readonly PublisherSubscriptionReport[], StoreFailure>;
  resume(
    id: string,
  ): ResultAsync<
    'resumed' | 'not-found' | 'not-stopped' | 'not-authorized' | 'changed-meanwhile',
    StoreFailure
  >;
  unsubscribe(id: string): ResultAsync<'deleted' | 'not-found', StoreFailure>;
  /**
   * What in this publisher needs a person now: every stopped delivery, every delivery failing
   * for an hour, every subscription in initial copy for 24 hours, and the subscribers that
   * refused this application's credentials and have not accepted a delivery since — as this
   * instance has seen it.
   */
  availability(): ResultAsync<readonly AvailabilitySituation[], StoreFailure>;
}

const DEFAULT_BATCH_SIZE = MAX_BATCH_SIZE;
/** How long an event every subscription has accepted is kept, when `retentionMs` is left out: 30 days. */
export const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * The longest `retentionMs` accepted: 719,162 days, those from 0001-01-01 to 1970-01-01. Not a
 * business limit: it keeps the cutoff, now minus the retention, at or after the year 1 for any
 * clock from 1970 on, so it is always a valid JavaScript date and Postgres timestamp, which a safe
 * integer near its maximum would not be.
 */
export const MAX_RETENTION_MS = 719_162 * 24 * 60 * 60 * 1000;
const MAX_DUMP_PAGE = 500;
/** Batches delivered to one subscription in one pass, so one busy subscriber cannot hold the runner. */
const MAX_BATCHES_PER_PASS = 20;

function validateConfiguration<T>(config: PublisherConfig<T>): Result<void, ConfigurationError> {
  const problems: string[] = [];
  if (!isApplicationName(config.application))
    problems.push(`"${config.application}" is not an application name`);
  const published = new Set<string>();
  for (const { type } of config.eventTypes) {
    if (!isEventTypeName(type))
      problems.push(`"${type}" is not an event type with its major version`);
    if (published.has(type)) problems.push(`"${type}" is declared twice`);
    published.add(type);
  }
  for (const [subscriber, types] of Object.entries(config.allowList)) {
    if (!isApplicationName(subscriber))
      problems.push(`the allow list names "${subscriber}", which is not an application name`);
    for (const type of types)
      if (!published.has(type))
        problems.push(
          `the allow list gives "${subscriber}" the type "${type}", which is not published`,
        );
  }
  const { batchSize } = config;
  if (
    batchSize !== undefined &&
    (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE)
  )
    problems.push(
      `the batch size must be between 1 and ${MAX_BATCH_SIZE}, which is what a subscriber accepts`,
    );
  const { retentionMs } = config;
  if (
    retentionMs !== undefined &&
    (!Number.isSafeInteger(retentionMs) || retentionMs < 1 || retentionMs > MAX_RETENTION_MS)
  )
    problems.push(
      `the retention must be a positive whole number of milliseconds up to ${MAX_RETENTION_MS} (719,162 days, so the cutoff is a valid date), not ${String(retentionMs)}`,
    );
  return problems.length === 0 ? ok(undefined) : err({ kind: 'invalid-configuration', problems });
}

/** Events carry personal data and every delivery carries a token: HTTPS, unless a test allows HTTP. */
function isDeliveryUrl(value: string, allowHttp: boolean): boolean {
  const parsed = URL.canParse(value) ? new URL(value) : undefined;
  if (parsed === undefined) return false;
  return parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
}

export function createPublisher<Transaction>(
  config: PublisherConfig<Transaction>,
): Result<Publisher<Transaction>, ConfigurationError> {
  return validateConfiguration(config).map(() => buildPublisher(config));
}

function buildPublisher<Transaction>(config: PublisherConfig<Transaction>): Publisher<Transaction> {
  const { store, reporter, subscriberClient } = config;
  const clock = config.clock ?? systemClock;
  const ids = config.ids ?? randomIds;
  const batchSize = config.batchSize ?? DEFAULT_BATCH_SIZE;
  const retentionMs = config.retentionMs ?? DEFAULT_RETENTION_MS;
  const eventTypes = new Map(config.eventTypes.map((declared) => [declared.type, declared]));
  const listeners: Array<() => void> = [];
  const credentialRejections = new CredentialRejections();

  function prepare(event: EventToRecord): ResultAsync<EventToAppend, RecordFailure> {
    const declared = eventTypes.get(event.type);
    if (declared === undefined) return errAsync({ kind: 'unknown-event-type', type: event.type });
    if (typeof event.subject !== 'string' || event.subject === '')
      return errAsync({ kind: 'invalid-event', type: event.type, problem: 'the subject is empty' });
    if (!Number.isSafeInteger(event.subjectVersion) || event.subjectVersion < 1)
      return errAsync({
        kind: 'invalid-event',
        type: event.type,
        problem: 'the subject version is not a positive integer',
      });
    return validateAgainstSchema(event.type, declared.schema, event.data).map(() => ({
      id: ids.uuid(),
      source: config.application,
      type: event.type,
      subject: event.subject,
      subjectVersion: event.subjectVersion,
      time: clock.now(),
      traceparent: currentTraceparent(),
      data: event.data,
    }));
  }

  function record(
    transaction: Transaction,
    events: readonly EventToRecord[],
  ): ResultAsync<void, RecordFailure> {
    if (events.length === 0) return okAsync(undefined);
    return ResultAsync.combine(events.map(prepare))
      .andThen((prepared) => store.appendEvents(transaction, prepared))
      .map(() => {
        for (const listener of listeners) listener();
      });
  }

  /** The types of `types` that the allow list no longer gives `subscriber`. */
  function unauthorizedTypes(subscriber: string, types: readonly string[]): readonly string[] {
    const allowed = new Set(config.allowList[subscriber] ?? []);
    return types.filter((type) => !allowed.has(type));
  }

  function ownSubscription(
    caller: string,
    id: string,
  ): ResultAsync<Result<PublisherSubscription, OwnSubscriptionRefusal>, StoreFailure> {
    return store.findSubscriptionById(id).map((found) => {
      if (found === undefined) return err({ kind: 'subscription-not-found' as const });
      if (found.subscriber !== caller) return err({ kind: 'not-your-subscription' as const });
      return ok(found);
    });
  }

  function answerExisting(
    existing: PublisherSubscription,
    request: { readonly types: readonly string[]; readonly deliveryUrl: string },
  ): ResultAsync<Result<SubscribeOutcome, SubscribeRefusal>, StoreFailure> {
    if (!sameTypes(existing.types, request.types))
      return okAsync(err({ kind: 'different-types', existing: existing.types }));
    const outcome = ok<SubscribeOutcome, SubscribeRefusal>({
      created: false,
      id: existing.id,
      state: existing.status.kind,
    });
    if (existing.deliveryUrl === request.deliveryUrl) return okAsync(outcome);
    // The subscriber moved: the subscription is the same, only its address changes.
    return store
      .saveSubscription({
        ...existing,
        deliveryUrl: request.deliveryUrl,
        revision: existing.revision + 1,
      })
      .map(() => outcome);
  }

  function subscribe(
    caller: string,
    request: { readonly types: readonly string[]; readonly deliveryUrl: string },
  ): ResultAsync<Result<SubscribeOutcome, SubscribeRefusal>, StoreFailure> {
    if (request.types.length === 0)
      return okAsync(err({ kind: 'invalid-request', problem: 'no event types' }));
    if (!isDeliveryUrl(request.deliveryUrl, config.allowHttpDeliveryUrls === true))
      return okAsync(
        err({ kind: 'invalid-request', problem: 'the delivery URL is not an http(s) URL' }),
      );
    const unknown = request.types.filter((type) => !eventTypes.has(type));
    if (unknown.length > 0) return okAsync(err({ kind: 'unknown-type', types: unknown }));
    const allowed = new Set(config.allowList[caller] ?? []);
    const forbidden = request.types.filter((type) => !allowed.has(type));
    if (forbidden.length > 0) return okAsync(err({ kind: 'not-authorized', types: forbidden }));

    return store.findSubscriptionBySubscriber(caller).andThen((existing) => {
      if (existing !== undefined) return answerExisting(existing, request);
      return store.highestPosition().andThen((position) => {
        const subscription: PublisherSubscription = {
          id: ids.uuid(),
          subscriber: caller,
          types: [...new Set(request.types)].sort(),
          deliveryUrl: request.deliveryUrl,
          registeredAtPosition: position,
          acceptedUpTo: position,
          createdAt: clock.now(),
          revision: 1,
          status: { kind: 'initial-copy', staleReported: false },
        };
        return store.insertSubscription(subscription).andThen((inserted) => {
          switch (inserted) {
            case 'inserted':
              return okAsync(
                ok<SubscribeOutcome, SubscribeRefusal>({
                  created: true,
                  id: subscription.id,
                  state: 'initial-copy',
                }),
              );
            case 'subscriber-already-subscribed':
              // Two requests of the same subscriber raced; answer from the winner.
              return store
                .findSubscriptionBySubscriber(caller)
                .andThen((winner) =>
                  winner === undefined
                    ? subscribe(caller, request)
                    : answerExisting(winner, request),
                );
          }
        });
      });
    });
  }

  function unsubscribeFor(
    caller: string,
    id: string,
  ): ResultAsync<Result<void, OwnSubscriptionRefusal>, StoreFailure> {
    return ownSubscription(caller, id).andThen((owned) => {
      if (owned.isErr()) return okAsync(err(owned.error));
      return store.deleteSubscription(id).map((deleted) => {
        switch (deleted) {
          case 'deleted':
            return ok(undefined);
          case 'not-found':
            return err({ kind: 'subscription-not-found' as const });
        }
      });
    });
  }

  function validateDumpItem(
    declared: PublishedEventType,
    item: DumpItem,
  ): ResultAsync<DumpItem, DumpFailure> {
    if (typeof item.subject !== 'string' || item.subject === '')
      return errAsync({
        kind: 'invalid-dump-item',
        type: declared.type,
        item: { kind: 'no-subject' },
      });
    if (!Number.isSafeInteger(item.subjectVersion) || item.subjectVersion < 1)
      return errAsync({
        kind: 'invalid-dump-item',
        type: declared.type,
        item: { kind: 'no-positive-version', subject: item.subject },
      });
    return validateAgainstSchema(declared.type, declared.schema, item.data)
      .map(() => item)
      .mapErr(function itemDoesNotSatisfySchema(violation): DumpFailure {
        return {
          kind: 'invalid-dump-item',
          type: declared.type,
          item: {
            kind: 'does-not-satisfy-schema',
            subject: item.subject,
            subjectVersion: item.subjectVersion,
            where: violation.where,
          },
        };
      });
  }

  /**
   * The defect is the publisher's own — its data or its dump — and only it can fix it, so it
   * reports at once rather than learn of it when the initial copy has been stuck for 24 hours.
   * The subscriber still gets the failure, and asks again until the item is fixed.
   */
  function reportInvalidDumpItem(
    subscription: PublisherSubscription,
  ): (failure: StoreFailure | DumpFailure) => ResultAsync<never, StoreFailure | DumpFailure> {
    return function reportIfInvalidItem(failure) {
      switch (failure.kind) {
        case 'invalid-dump-item':
          report(reporter, {
            kind: 'invalid-dump-item',
            subscriptionId: subscription.id,
            subscriber: subscription.subscriber,
            type: failure.type,
            item: failure.item,
          });
          break;
        case 'store-failure':
        case 'dump-read-failure':
          break;
      }
      return errAsync(failure);
    };
  }

  function dumpPage(
    caller: string,
    request: {
      readonly subscriptionId: string;
      readonly type: string;
      readonly cursor: string | null;
      readonly limit: number;
    },
  ): ResultAsync<Result<DumpPage, DumpRefusal>, StoreFailure | DumpFailure> {
    if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > MAX_DUMP_PAGE)
      return okAsync(
        err({
          kind: 'invalid-request',
          problem: `the limit is not between 1 and ${MAX_DUMP_PAGE}`,
        }),
      );
    return ownSubscription(caller, request.subscriptionId).andThen(
      (owned): ResultAsync<Result<DumpPage, DumpRefusal>, StoreFailure | DumpFailure> => {
        if (owned.isErr()) return okAsync(err(owned.error));
        const subscription = owned.value;
        const unauthorized = unauthorizedTypes(caller, subscription.types);
        if (unauthorized.length > 0)
          return okAsync(err({ kind: 'not-authorized', types: unauthorized }));
        if (subscription.status.kind !== 'initial-copy')
          return okAsync(err({ kind: 'not-in-initial-copy' }));
        if (!subscription.types.includes(request.type))
          return okAsync(err({ kind: 'type-not-in-subscription', type: request.type }));
        const declared = eventTypes.get(request.type);
        if (declared?.dump === undefined) return okAsync(ok({ items: [], nextCursor: null }));
        return declared
          .dump({ cursor: request.cursor, limit: request.limit })
          .andThen((page) =>
            ResultAsync.combine(page.items.map((item) => validateDumpItem(declared, item))).map(
              (items) => ok<DumpPage, DumpRefusal>({ items, nextCursor: page.nextCursor }),
            ),
          )
          .orElse(reportInvalidDumpItem(subscription));
      },
    );
  }

  function activate(
    caller: string,
    id: string,
  ): ResultAsync<Result<void, ActivateRefusal>, StoreFailure> {
    return ownSubscription(caller, id).andThen(
      (owned): ResultAsync<Result<void, ActivateRefusal>, StoreFailure> => {
        if (owned.isErr()) return okAsync(err(owned.error));
        const subscription = owned.value;
        const unauthorized = unauthorizedTypes(caller, subscription.types);
        if (unauthorized.length > 0)
          return okAsync(err({ kind: 'not-authorized', types: unauthorized }));
        switch (subscription.status.kind) {
          case 'active':
            return okAsync(ok(undefined));
          case 'stopped':
            return okAsync(err({ kind: 'subscription-stopped' }));
          case 'initial-copy':
            return store
              .saveSubscription({
                ...subscription,
                revision: subscription.revision + 1,
                status: { kind: 'active', health: { kind: 'healthy' } },
              })
              .andThen((saved) => {
                switch (saved) {
                  case 'saved':
                    for (const listener of listeners) listener();
                    return okAsync(ok<void, ActivateRefusal>(undefined));
                  case 'not-found':
                    return okAsync(err<void, ActivateRefusal>({ kind: 'subscription-not-found' }));
                  case 'changed-meanwhile':
                    return activate(caller, id);
                }
              });
        }
      },
    );
  }

  function save(subscription: PublisherSubscription): ResultAsync<boolean, StoreFailure> {
    return store
      .saveSubscription({ ...subscription, revision: subscription.revision + 1 })
      .map((saved) => saved === 'saved');
  }

  function failDelivery(
    subscription: PublisherSubscription & { readonly status: { readonly kind: 'active' } },
    failure: { readonly class: FailureClass; readonly message: string },
  ): ResultAsync<void, StoreFailure> {
    const now = clock.now();
    const next = afterFailure(subscription.status.health, failure, now);
    switch (next.kind) {
      case 'retry':
        return save({ ...subscription, status: { kind: 'active', health: next.health } }).map(
          () => undefined,
        );
      case 'stop':
        return save({
          ...subscription,
          status: { kind: 'stopped', stoppedAt: now, lastError: next.lastError },
        }).map((saved) => {
          if (saved)
            report(reporter, {
              kind: 'delivery-stopped',
              subscriptionId: subscription.id,
              subscriber: subscription.subscriber,
              lastError: next.lastError,
            });
        });
    }
  }

  function deliverBatches(
    subscription: PublisherSubscription & { readonly status: { readonly kind: 'active' } },
    remaining: number,
    lease: LeaseGuard,
  ): ResultAsync<void, StoreFailure> {
    if (remaining === 0) return okAsync(undefined);
    // Another instance may have taken over while the previous batch was out: stop then.
    return lease
      .stillHeld()
      .andThen((held) =>
        held ? deliverNextBatch(subscription, remaining, lease) : okAsync(undefined),
      );
  }

  function deliverNextBatch(
    subscription: PublisherSubscription & { readonly status: { readonly kind: 'active' } },
    remaining: number,
    lease: LeaseGuard,
  ): ResultAsync<void, StoreFailure> {
    return store
      .readEventsAfter(subscription.acceptedUpTo, subscription.types, batchSize)
      .andThen((events: readonly LoggedEvent[]) => {
        const last = events[events.length - 1];
        if (last === undefined) {
          if (subscription.status.health.kind === 'healthy') return okAsync(undefined);
          return save({
            ...subscription,
            status: { kind: 'active', health: { kind: 'healthy' } },
          }).map(() => undefined);
        }
        return subscriberClient
          .deliver(
            { subscriber: subscription.subscriber, deliveryUrl: subscription.deliveryUrl },
            { subscriptionId: subscription.id, events: events.map(toEnvelope) },
          )
          .andThen(({ acceptedUpTo }) => {
            credentialRejections.succeeded(subscription.subscriber);
            // A subscriber cannot accept what it was not sent.
            const accepted = Math.min(acceptedUpTo, last.position);
            if (accepted <= subscription.acceptedUpTo)
              return failDelivery(subscription, {
                class: 'permanent',
                message: `the subscriber accepted nothing (up to ${acceptedUpTo}, after ${subscription.acceptedUpTo})`,
              });
            const advanced = {
              ...subscription,
              acceptedUpTo: accepted,
              revision: subscription.revision + 1,
              status: { kind: 'active' as const, health: { kind: 'healthy' as const } },
            };
            return store.saveSubscription(advanced).andThen((saved) => {
              switch (saved) {
                case 'saved':
                  return events.length < batchSize
                    ? okAsync(undefined)
                    : deliverBatches(advanced, remaining - 1, lease);
                case 'not-found':
                case 'changed-meanwhile':
                  // Unsubscribed, resumed or otherwise changed while this batch was out:
                  // the next pass starts from what is stored.
                  return okAsync(undefined);
              }
            });
          })
          .orElse((failure) => {
            switch (failure.kind) {
              case 'store-failure':
                return errAsync(failure);
              case 'unreachable':
                return failDelivery(subscription, { class: 'transient', message: failure.message });
              case 'refused':
                return failDelivery(subscription, {
                  class: 'permanent',
                  message: `refused with ${failure.status} ${failure.code}: ${failure.message}`,
                });
              case 'credentials-rejected':
                credentialRejections.rejected(
                  subscription.subscriber,
                  failure.message,
                  clock.now(),
                );
                report(reporter, {
                  kind: 'credentials-rejected',
                  towards: subscription.subscriber,
                  message: failure.message,
                });
                return failDelivery(subscription, { class: 'permanent', message: failure.message });
            }
          });
      });
  }

  function deliverTo(
    subscription: PublisherSubscription,
    lease: LeaseGuard,
  ): ResultAsync<void, StoreFailure> {
    const now = clock.now();
    switch (subscription.status.kind) {
      case 'stopped':
        return okAsync(undefined);
      case 'initial-copy': {
        const stale = now.getTime() - subscription.createdAt.getTime() >= STALE_INITIAL_COPY_MS;
        if (!stale || subscription.status.staleReported) return okAsync(undefined);
        return save({ ...subscription, status: { kind: 'initial-copy', staleReported: true } }).map(
          (saved) => {
            if (saved)
              report(reporter, {
                kind: 'initial-copy-stuck',
                subscriptionId: subscription.id,
                subscriber: subscription.subscriber,
                since: subscription.createdAt,
              });
          },
        );
      }
      case 'active': {
        // Taken off the list: nothing more is delivered until it is back and resumed.
        const unauthorized = unauthorizedTypes(subscription.subscriber, subscription.types);
        if (unauthorized.length > 0)
          return save({
            ...subscription,
            status: {
              kind: 'stopped',
              stoppedAt: now,
              lastError: `${subscription.subscriber} is no longer authorized to receive: ${unauthorized.join(', ')}`,
            },
          }).map((saved) => {
            if (saved)
              report(reporter, {
                kind: 'subscriber-no-longer-authorized',
                subscriptionId: subscription.id,
                subscriber: subscription.subscriber,
                types: unauthorized,
              });
          });
        const { health } = subscription.status;
        if (longFailureDue(health, now) && health.kind === 'retrying') {
          return save({
            ...subscription,
            status: { kind: 'active', health: markLongFailureReported(health) },
          }).map((saved) => {
            if (saved)
              report(reporter, {
                kind: 'delivery-failing-for-an-hour',
                subscriptionId: subscription.id,
                subscriber: subscription.subscriber,
                failingSince: health.failingSince,
                lastError: health.lastError,
              });
          });
        }
        if (!isDue(health, now)) return okAsync(undefined);
        return deliverBatches(
          { ...subscription, status: subscription.status },
          MAX_BATCHES_PER_PASS,
          lease,
        );
      }
    }
  }

  function deliverPending(lease: LeaseGuard = noLeaseRequired): ResultAsync<void, StoreFailure> {
    return store
      .listSubscriptions()
      .andThen((subscriptions) =>
        ResultAsync.combine(subscriptions.map((subscription) => deliverTo(subscription, lease))),
      )
      .map(() => undefined);
  }

  function status(): ResultAsync<readonly PublisherSubscriptionReport[], StoreFailure> {
    return store.listSubscriptions().andThen((subscriptions) =>
      ResultAsync.combine(
        subscriptions.map((subscription) =>
          store
            .countEventsAfter(subscription.acceptedUpTo, subscription.types)
            .map(({ count, oldest }) => ({
              subscription,
              pending: count,
              oldestPending: oldest,
            })),
        ),
      ),
    );
  }

  function resume(
    id: string,
  ): ResultAsync<
    'resumed' | 'not-found' | 'not-stopped' | 'not-authorized' | 'changed-meanwhile',
    StoreFailure
  > {
    return store.findSubscriptionById(id).andThen((subscription) => {
      if (subscription === undefined) return okAsync('not-found' as const);
      if (subscription.status.kind !== 'stopped') return okAsync('not-stopped' as const);
      if (unauthorizedTypes(subscription.subscriber, subscription.types).length > 0)
        return okAsync('not-authorized' as const);
      return store
        .saveSubscription({
          ...subscription,
          revision: subscription.revision + 1,
          status: { kind: 'active', health: { kind: 'healthy' } },
        })
        .map((saved) => {
          switch (saved) {
            case 'saved':
              for (const listener of listeners) listener();
              return 'resumed' as const;
            case 'not-found':
              return 'not-found' as const;
            case 'changed-meanwhile':
              return 'changed-meanwhile' as const;
          }
        });
    });
  }

  function checkNoRetiredTypeIsSubscribed(): ResultAsync<
    void,
    RetiredTypeStillSubscribed | StoreFailure
  > {
    return store.listSubscriptions().andThen((subscriptions) => {
      for (const subscription of subscriptions) {
        const retired = subscription.types.find((type) => !eventTypes.has(type));
        if (retired !== undefined)
          return errAsync<void, RetiredTypeStillSubscribed>({
            kind: 'retired-type-still-subscribed',
            type: retired,
            subscribers: subscriptions
              .filter((other) => other.types.includes(retired))
              .map((other) => other.subscriber),
          });
      }
      return okAsync(undefined);
    });
  }

  function availability(): ResultAsync<readonly AvailabilitySituation[], StoreFailure> {
    return store.listSubscriptions().map(function situationsOf(subscriptions) {
      const now = clock.now();
      const subscribers = new Set(subscriptions.map((subscription) => subscription.subscriber));
      // A rejection towards an application that no longer has a subscription can never clear:
      // nothing will call it again.
      const rejections = credentialRejections
        .situations()
        .filter(function stillDeliveredTo(situation) {
          return situation.kind === 'credentials-rejected' && subscribers.has(situation.towards);
        });
      return [
        ...subscriptions.flatMap((subscription) => publisherSituations(subscription, now)),
        ...rejections,
      ];
    });
  }

  return {
    application: config.application,
    record,
    onRecorded: (listener) => {
      listeners.push(listener);
    },
    subscribe,
    unsubscribeFor,
    dumpPage,
    activate,
    deliverPending,
    deleteDeliveredEvents: () =>
      store.deleteDeliveredEventsRecordedBefore(new Date(clock.now().getTime() - retentionMs)),
    checkNoRetiredTypeIsSubscribed,
    status,
    resume,
    unsubscribe: (id) => store.deleteSubscription(id),
    availability,
  };
}
