import { Result, ResultAsync, err, errAsync, ok, okAsync } from 'neverthrow';
import { MAX_BATCH_SIZE, parseEnvelope, type LoggedEvent } from './events.js';
import { isApplicationName, isEventTypeName } from './names.js';
import type {
  CallFailure,
  Clock,
  DiscardCause,
  DiscardedInbox,
  FailureOrigin,
  FailureReporter,
  InboxSummary,
  LeaseGuard,
  PublisherClient,
  StoreFailure,
  SubscriberStore,
} from './ports.js';
import {
  describeSchemaViolation,
  validateAgainstSchema,
  type SchemaViolation,
  type SchemaViolationWhere,
  type StandardSchemaV1,
} from './schema.js';
import {
  LONG_FAILURE_MS,
  afterFailure,
  isDue,
  transientWait,
  longFailureDue,
  markLongFailureReported,
  type FailureClass,
  type QueueHealth,
  type SubscriberSubscription,
} from './subscriptions.js';
import { continueTrace } from './trace.js';
import { noLeaseRequired, systemClock } from './defaults.js';
import type { ConfigurationError } from './publisher.js';
import { report } from './reporting.js';
import { describeError } from './foreign-errors.js';
import { subscriberSituations, type AvailabilitySituation } from './availability.js';

/** What a handler receives: the state of one aggregate, from an event or from the initial copy. */
export interface ReceivedState<Data> {
  readonly type: string;
  readonly subject: string;
  readonly subjectVersion: number;
  readonly data: Data;
  readonly origin:
    | {
        readonly kind: 'event';
        readonly id: string;
        readonly source: string;
        readonly time: Date;
        readonly position: number;
      }
    | { readonly kind: 'initial-copy'; readonly source: string };
}

/**
 * What a handler may fail with. It declares which of its failures are transient; any
 * other failure, a thrown exception included, is permanent.
 */
export type HandlerFailure =
  | { readonly kind: 'transient'; readonly reason: string }
  | { readonly kind: 'permanent'; readonly reason: string };

/**
 * A thin adapter: it translates the state into one entry point of the application's
 * business logic, which must give the same result when the same state arrives twice. One
 * that keeps a copy applies the version rule — store only when `subjectVersion` is greater
 * than the one held; one that reacts checks whether that fact already produced its effect,
 * by `origin.source` and `origin.id` or by a key of its own domain.
 */
export type EventHandler<Transaction, Data> = (
  state: ReceivedState<Data>,
  transaction: Transaction,
) => ResultAsync<void, HandlerFailure>;

export interface SubscribedEventType<Transaction> {
  readonly type: string;
  readonly schema: StandardSchemaV1;
  readonly handle: EventHandler<Transaction, unknown>;
}

/** Declares one subscribed type, with the handler typed after its schema. */
export function handle<Transaction, Schema extends StandardSchemaV1>(
  type: string,
  schema: Schema,
  handler: EventHandler<Transaction, StandardSchemaV1.InferOutput<Schema>>,
): SubscribedEventType<Transaction> {
  return { type, schema, handle: handler as EventHandler<Transaction, unknown> };
}

export interface SubscriptionDeclaration<Transaction> {
  /** The publisher's application name. */
  readonly publisher: string;
  /** Every type received from it, with its version. */
  readonly eventTypes: readonly SubscribedEventType<Transaction>[];
  /**
   * Whether the subscription starts by reading the current state of every aggregate of its
   * types: `true` (the default) for one that keeps a copy, a projection; `false` for one
   * that only reacts, which starts from the moment it is registered and, from the deploy
   * that declares it on, receives no state with `origin.kind === 'initial-copy'`. It
   * decides how a subscription starts: one that is already active stays as it is, and
   * taking a copy for it is unsubscribing and subscribing again.
   */
  readonly initialCopy?: boolean;
}

/** Whether the subscription starts with the initial copy: unless it says it does not. */
function takesInitialCopy<Transaction>(declaration: SubscriptionDeclaration<Transaction>): boolean {
  return declaration.initialCopy !== false;
}

export interface SubscriberConfig<Transaction> {
  readonly application: string;
  /** Where this application receives deliveries: its base URL and the library's route. */
  readonly deliveryUrl: string;
  readonly subscriptions: readonly SubscriptionDeclaration<Transaction>[];
  readonly store: SubscriberStore<Transaction>;
  readonly publisherClient: PublisherClient;
  readonly reporter: FailureReporter;
  readonly clock?: Clock;
  readonly dumpPageSize?: number;
}

export type ReceiveRefusal =
  | { readonly kind: 'invalid-batch'; readonly problem: string }
  | { readonly kind: 'subscription-not-found' }
  | { readonly kind: 'not-your-subscription' }
  | { readonly kind: 'type-not-in-subscription'; readonly position: number; readonly type: string }
  | {
      readonly kind: 'event-does-not-satisfy-schema';
      readonly position: number;
      readonly type: string;
      /** The fields that fail, never what the validator said: this goes back to the publisher. */
      readonly where: SchemaViolationWhere;
    };

export interface SubscriberSubscriptionReport {
  readonly subscription: SubscriberSubscription;
  readonly inbox: InboxSummary;
}

/** Where a declared subscription stands in this process. */
export type SubscribingState =
  | { readonly kind: 'subscribed'; readonly subscriptionId: string }
  | {
      readonly kind: 'pending';
      readonly failingSince: Date | undefined;
      readonly nextAttemptAt: Date;
      readonly attempts: number;
      readonly lastError: string | undefined;
      /** Whether the publisher refused the subscription in this streak: it alerts until accepted. */
      readonly refusalReported: boolean;
      /** Whether the last attempt failed because this application's credentials were refused. */
      readonly credentialsRejected: boolean;
      readonly longFailureReported: boolean;
    };

export interface Subscriber {
  readonly application: string;
  /**
   * One pass over the declared subscriptions that are not yet confirmed: subscribe, take
   * the initial copy when it is new and the declaration takes one, activate. The runner
   * calls it until all are confirmed.
   */
  ensureSubscribed(lease?: LeaseGuard): ResultAsync<void, StoreFailure>;
  subscribingStates(): ReadonlyMap<string, SubscribingState>;
  /** A delivery, from `caller`. */
  receive(
    caller: string,
    body: unknown,
  ): ResultAsync<Result<{ readonly acceptedUpTo: number }, ReceiveRefusal>, StoreFailure>;
  /** One pass of processing every inbox that is due. The runner calls it. */
  processPending(lease?: LeaseGuard): ResultAsync<void, StoreFailure>;
  /** Called after each accepted delivery, so the runner of this instance wakes up. */
  onReceived(listener: () => void): void;

  status(): ResultAsync<readonly SubscriberSubscriptionReport[], StoreFailure>;
  resume(
    id: string,
  ): ResultAsync<'resumed' | 'not-found' | 'not-stopped' | 'changed-meanwhile', StoreFailure>;
  unsubscribe(id: string): ResultAsync<'deleted' | 'not-found', StoreFailure | CallFailure>;
  /**
   * What in this subscriber needs a person now: every stopped inbox, every inbox failing for
   * an hour, and every declared subscription that is not confirmed because the publisher
   * refuses it, refuses this application's credentials, or has failed for an hour — as this
   * instance has seen it.
   */
  availability(): ResultAsync<readonly AvailabilitySituation[], StoreFailure>;
}

/** The situations of a declared subscription while it is subscribed to, in this instance. */
export function subscribingSituations(
  publisher: string,
  state: SubscribingState,
  now: Date,
): readonly AvailabilitySituation[] {
  switch (state.kind) {
    case 'subscribed':
      return [];
    case 'pending': {
      const { failingSince, lastError } = state;
      // Not failing yet: it has not been tried, or it has only ever lost the lease.
      if (failingSince === undefined || lastError === undefined) return [];
      const situations: AvailabilitySituation[] = [];
      if (state.refusalReported)
        situations.push({
          kind: 'subscription-refused',
          publisher,
          since: failingSince,
          lastError,
        });
      if (state.credentialsRejected)
        situations.push({
          kind: 'credentials-rejected',
          towards: publisher,
          since: failingSince,
          lastError,
        });
      if (situations.length === 0 && now.getTime() - failingSince.getTime() >= LONG_FAILURE_MS)
        situations.push({
          kind: 'failing-for-an-hour',
          queue: { kind: 'subscribing', publisher },
          since: failingSince,
          lastError,
        });
      return situations;
    }
  }
}

const DEFAULT_DUMP_PAGE_SIZE = 100;
/**
 * The most discarded events an `unprocessed-events-discarded` report names, the first in order
 * of position; its `count` is always the whole number. Decided by David on 2026-12-09.
 */
export const MAX_DISCARDED_EVENTS_REPORTED = 1000;
/** Events processed from one inbox in one pass. */
const MAX_EVENTS_PER_PASS = 200;

/**
 * A handler threw, or its result rejected, instead of returning a failure: permanent. `error`
 * is what it threw, as it was, which can quote the event's data: only its class and code are
 * kept, and it goes to the application's reporter as the origin of a report.
 */
type HandlerThrew = {
  readonly kind: 'handler-threw';
  readonly type: string;
  readonly error: unknown;
};

type ProcessingFailure =
  | HandlerFailure
  | HandlerThrew
  | SchemaViolation
  | StoreFailure
  | { readonly kind: 'unexpected'; readonly reason: string };

type SubscribingFailure =
  | CallFailure
  | StoreFailure
  | SchemaViolation
  | HandlerFailure
  | HandlerThrew
  | { readonly kind: 'unexpected'; readonly reason: string }
  /** Another instance took the runner's lease mid-way: it carries on, nothing failed. */
  | { readonly kind: 'lease-lost' };

function validateConfiguration<T>(config: SubscriberConfig<T>): Result<void, ConfigurationError> {
  const problems: string[] = [];
  if (!isApplicationName(config.application))
    problems.push(`"${config.application}" is not an application name`);
  const publishers = new Set<string>();
  for (const declaration of config.subscriptions) {
    if (!isApplicationName(declaration.publisher))
      problems.push(`"${declaration.publisher}" is not an application name`);
    if (publishers.has(declaration.publisher))
      problems.push(
        `"${declaration.publisher}" is subscribed to twice: one subscription per publisher`,
      );
    publishers.add(declaration.publisher);
    if (declaration.eventTypes.length === 0)
      problems.push(`the subscription to "${declaration.publisher}" has no event types`);
    if (declaration.initialCopy !== undefined && typeof declaration.initialCopy !== 'boolean')
      problems.push(
        `the subscription to "${declaration.publisher}" has an initialCopy that is not true or false`,
      );
    const types = new Set<string>();
    for (const { type } of declaration.eventTypes) {
      if (!isEventTypeName(type))
        problems.push(`"${type}" is not an event type with its major version`);
      if (types.has(type))
        problems.push(`"${type}" is declared twice for "${declaration.publisher}"`);
      types.add(type);
    }
  }
  return problems.length === 0 ? ok(undefined) : err({ kind: 'invalid-configuration', problems });
}

/** What the subscriber keeps as a last error and reports: never the text of an error it did not make. */
function describe(failure: SubscribingFailure | ProcessingFailure): string {
  switch (failure.kind) {
    case 'unreachable':
    case 'credentials-rejected':
      return failure.message;
    case 'refused':
      return `refused with ${failure.status} ${failure.code}: ${failure.message}`;
    case 'store-failure':
      return `the store failed to ${failure.operation}: ${describeError(failure.cause)}`;
    case 'schema-violation':
      return describeSchemaViolation(failure.type, failure.where);
    case 'handler-threw':
      return `the handler of ${failure.type} failed unexpectedly: ${describeError(failure.error)}`;
    case 'transient':
    case 'permanent':
    case 'unexpected':
      return failure.reason;
    case 'lease-lost':
      return 'another instance took over';
  }
}

/** The error a failure came from, for the application's reporter, when it is one the library did not make. */
function originOf(failure: SubscribingFailure | ProcessingFailure): FailureOrigin | undefined {
  switch (failure.kind) {
    case 'store-failure':
      return { error: failure.cause };
    case 'handler-threw':
      return { error: failure.error };
    case 'unreachable':
    case 'credentials-rejected':
    case 'refused':
    case 'schema-violation':
    case 'transient':
    case 'permanent':
    case 'unexpected':
    case 'lease-lost':
      return undefined;
  }
}

function classify(failure: ProcessingFailure): FailureClass {
  switch (failure.kind) {
    case 'transient':
    case 'store-failure':
      return 'transient';
    case 'permanent':
    case 'schema-violation':
    case 'handler-threw':
    case 'unexpected':
      return 'permanent';
  }
}

export function createSubscriber<Transaction>(
  config: SubscriberConfig<Transaction>,
): Result<Subscriber, ConfigurationError> {
  return validateConfiguration(config).map(() => buildSubscriber(config));
}

function buildSubscriber<Transaction>(config: SubscriberConfig<Transaction>): Subscriber {
  const { store, reporter, publisherClient } = config;
  const clock = config.clock ?? systemClock;
  const dumpPageSize = config.dumpPageSize ?? DEFAULT_DUMP_PAGE_SIZE;
  const declarations = new Map(
    config.subscriptions.map((declaration) => [declaration.publisher, declaration]),
  );
  const listeners: Array<() => void> = [];
  const subscribing = new Map<string, SubscribingState>(
    config.subscriptions.map((declaration) => [
      declaration.publisher,
      {
        kind: 'pending',
        failingSince: undefined,
        nextAttemptAt: new Date(0),
        attempts: 0,
        lastError: undefined,
        refusalReported: false,
        credentialsRejected: false,
        longFailureReported: false,
      },
    ]),
  );

  function eventTypeOf(
    publisher: string,
    type: string,
  ): SubscribedEventType<Transaction> | undefined {
    return declarations.get(publisher)?.eventTypes.find((declared) => declared.type === type);
  }

  function runHandler(
    declared: SubscribedEventType<Transaction>,
    state: ReceivedState<unknown>,
    transaction: Transaction,
  ): ResultAsync<void, HandlerFailure | HandlerThrew> {
    function threw(error: unknown): HandlerThrew {
      return { kind: 'handler-threw', type: declared.type, error };
    }
    // A handler that throws, or whose result rejects, failed in a way it did not declare.
    const started = Result.fromThrowable(() => declared.handle(state, transaction), threw)();
    if (started.isErr()) return errAsync(started.error);
    type Outcome = Result<void, HandlerFailure | HandlerThrew>;
    return new ResultAsync(
      Promise.resolve(started.value).then(
        (result): Outcome => result,
        (error: unknown): Outcome => err(threw(error)),
      ),
    );
  }

  // ------------------------------------------------------------ subscribing

  function applyDumpPage(
    publisher: string,
    declared: SubscribedEventType<Transaction>,
    items: readonly {
      readonly subject: string;
      readonly subjectVersion: number;
      readonly data: unknown;
    }[],
  ): ResultAsync<void, SubscribingFailure> {
    return ResultAsync.combine(
      items.map((item) =>
        validateAgainstSchema(declared.type, declared.schema, item.data).map((data) => ({
          item,
          data,
        })),
      ),
    ).andThen((validated) =>
      store.transaction((transaction) =>
        validated.reduce<ResultAsync<void, SubscribingFailure>>(
          (previous, { item, data }) =>
            previous.andThen(() =>
              runHandler(
                declared,
                {
                  type: declared.type,
                  subject: item.subject,
                  subjectVersion: item.subjectVersion,
                  data,
                  origin: { kind: 'initial-copy', source: publisher },
                },
                transaction,
              ),
            ),
          okAsync(undefined),
        ),
      ),
    );
  }

  /** Fails with `lease-lost` once another instance holds the runner's lease. */
  function ensureLeaseHeld(lease: LeaseGuard): ResultAsync<void, SubscribingFailure> {
    return lease
      .stillHeld()
      .andThen((held) =>
        held ? okAsync(undefined) : errAsync<void, SubscribingFailure>({ kind: 'lease-lost' }),
      );
  }

  /**
   * Reports the events a subscription's inbox still held when it was deleted, once that
   * deletion committed: they are gone, and nothing else would say so. An empty inbox lost
   * nothing, and reports nothing.
   */
  function reportDiscarded(
    subscriptionId: string,
    publisher: string,
    cause: DiscardCause,
    discarded: DiscardedInbox,
  ): void {
    if (discarded.count === 0) return;
    report(reporter, {
      kind: 'unprocessed-events-discarded',
      subscriptionId,
      publisher,
      cause,
      count: discarded.count,
      events: discarded.first,
      truncated: discarded.count > discarded.first.length,
    });
  }

  /**
   * Stores the subscription the publisher answered with, replacing what this application had
   * for that publisher, only while this instance still holds the lease: once delivery has
   * started, a replace by an instance that lost it would wipe what the other one received.
   * What the replaced one's inbox had not processed is discarded with it, and reported.
   */
  function storeLocally(
    id: string,
    publisher: string,
    types: readonly string[],
    lease: LeaseGuard,
  ): ResultAsync<void, SubscribingFailure> {
    function reportWhatTheReplacedOneDiscarded(
      stored:
        | { readonly kind: 'inserted' }
        | {
            readonly kind: 'replaced';
            readonly replacedId: string;
            readonly discarded: DiscardedInbox;
          },
    ): void {
      switch (stored.kind) {
        case 'inserted':
          return;
        case 'replaced':
          reportDiscarded(
            stored.replacedId,
            publisher,
            { kind: 'replaced', by: id },
            stored.discarded,
          );
          return;
      }
    }
    return ensureLeaseHeld(lease)
      .andThen(() =>
        store.replaceSubscription(
          newLocalSubscription(id, publisher, types),
          MAX_DISCARDED_EVENTS_REPORTED,
        ),
      )
      .map(reportWhatTheReplacedOneDiscarded);
  }

  function dumpType(
    publisher: string,
    subscriptionId: string,
    declared: SubscribedEventType<Transaction>,
    cursor: string | null,
    lease: LeaseGuard,
  ): ResultAsync<void, SubscribingFailure> {
    return ensureLeaseHeld(lease)
      .andThen(() =>
        publisherClient.dumpPage(publisher, {
          subscriptionId,
          type: declared.type,
          cursor,
          limit: dumpPageSize,
        }),
      )
      .andThen((page) =>
        applyDumpPage(publisher, declared, page.items).andThen(() =>
          page.nextCursor === null
            ? okAsync(undefined)
            : dumpType(publisher, subscriptionId, declared, page.nextCursor, lease),
        ),
      );
  }

  /** Takes the initial copy of every type, then activates. */
  function takeInitialCopy(
    declaration: SubscriptionDeclaration<Transaction>,
    subscriptionId: string,
    lease: LeaseGuard,
  ): ResultAsync<void, SubscribingFailure> {
    return declaration.eventTypes
      .reduce<ResultAsync<void, SubscribingFailure>>(
        (previous, declared) =>
          previous.andThen(() =>
            dumpType(declaration.publisher, subscriptionId, declared, null, lease),
          ),
        okAsync(undefined),
      )
      .andThen(() => publisherClient.activate(declaration.publisher, subscriptionId));
  }

  /**
   * Starts the delivery of a subscription in initial copy: after reading the current state
   * when it takes the initial copy, at once when it only reacts.
   */
  function startDelivery(
    declaration: SubscriptionDeclaration<Transaction>,
    subscriptionId: string,
    lease: LeaseGuard,
  ): ResultAsync<void, SubscribingFailure> {
    return takesInitialCopy(declaration)
      ? takeInitialCopy(declaration, subscriptionId, lease)
      : ensureLeaseHeld(lease).andThen(() =>
          publisherClient.activate(declaration.publisher, subscriptionId),
        );
  }

  function newLocalSubscription(
    id: string,
    publisher: string,
    types: readonly string[],
  ): SubscriberSubscription {
    return {
      id,
      publisher,
      types,
      lastReceivedPosition: 0,
      revision: 1,
      processing: { kind: 'running', health: { kind: 'healthy' } },
    };
  }

  type Attempt =
    { readonly kind: 'subscribed'; readonly id: string } | { readonly kind: 'again-now' };

  function subscribeOnce(
    declaration: SubscriptionDeclaration<Transaction>,
    lease: LeaseGuard,
  ): ResultAsync<Attempt, SubscribingFailure> {
    const types = declaration.eventTypes.map((declared) => declared.type).sort();
    return publisherClient
      .subscribe(declaration.publisher, { types, deliveryUrl: config.deliveryUrl })
      .andThen(({ id, state }) =>
        store
          .findSubscriptionByPublisher(declaration.publisher)
          .andThen((local): ResultAsync<Attempt, SubscribingFailure> => {
            const subscribed = { kind: 'subscribed' as const, id };
            switch (state) {
              case 'initial-copy': {
                const prepared: ResultAsync<void, SubscribingFailure> =
                  local?.id === id
                    ? okAsync(undefined)
                    : storeLocally(id, declaration.publisher, types, lease);
                return prepared
                  .andThen(() => startDelivery(declaration, id, lease))
                  .map(() => subscribed);
              }
              case 'active':
              case 'stopped':
                if (local?.id === id) return okAsync(subscribed);
                // The publisher delivers to a subscription this application does not know:
                // what it had was lost. One that only reacts has no copy to rebuild, and
                // subscribing again would drop what the publisher still has pending for
                // it: it takes that subscription as its own and goes on from there.
                if (!takesInitialCopy(declaration))
                  return storeLocally(id, declaration.publisher, types, lease).map(
                    () => subscribed,
                  );
                // One that keeps a copy rebuilds it: unsubscribe, and subscribe again at once.
                return publisherClient
                  .unsubscribe(declaration.publisher, id)
                  .map(() => ({ kind: 'again-now' as const }));
            }
          }),
      );
  }

  function afterSubscribingFailure(
    publisher: string,
    previous: SubscribingState & { readonly kind: 'pending' },
    failure: SubscribingFailure,
  ): SubscribingState {
    const now = clock.now();
    const message = describe(failure);
    let refusalReported = previous.refusalReported;
    switch (failure.kind) {
      case 'refused':
        if (!refusalReported)
          report(reporter, {
            kind: 'subscription-refused',
            publisher,
            reason: failure.code,
            message: failure.message,
          });
        refusalReported = true;
        break;
      case 'credentials-rejected':
        report(reporter, {
          kind: 'credentials-rejected',
          towards: publisher,
          message: failure.message,
        });
        break;
      case 'unreachable':
      case 'store-failure':
      case 'schema-violation':
      case 'transient':
      case 'permanent':
      case 'handler-threw':
      case 'unexpected':
      case 'lease-lost':
        break;
    }
    const failingSince = previous.failingSince ?? now;
    const attempts = previous.attempts + 1;
    // Subscribing is retried without end, refusals included: it is what the application
    // declared it needs, and a refusal clears once the publisher adds it to its list.
    const nextAttemptAt = new Date(now.getTime() + transientWait(attempts));
    let longFailureReported = previous.longFailureReported;
    if (!longFailureReported && now.getTime() - failingSince.getTime() >= LONG_FAILURE_MS) {
      report(
        reporter,
        { kind: 'subscribing-failing-for-an-hour', publisher, failingSince, lastError: message },
        originOf(failure),
      );
      longFailureReported = true;
    }
    return {
      kind: 'pending',
      failingSince,
      nextAttemptAt,
      attempts,
      lastError: message,
      refusalReported,
      credentialsRejected: failure.kind === 'credentials-rejected',
      longFailureReported,
    };
  }

  function ensureOne(
    declaration: SubscriptionDeclaration<Transaction>,
    rounds: number,
    lease: LeaseGuard,
  ): ResultAsync<void, StoreFailure> {
    const current = subscribing.get(declaration.publisher);
    if (current === undefined || current.kind === 'subscribed') return okAsync(undefined);
    if (current.nextAttemptAt.getTime() > clock.now().getTime()) return okAsync(undefined);
    return subscribeOnce(declaration, lease)
      .map((attempt) => {
        switch (attempt.kind) {
          case 'subscribed':
            subscribing.set(declaration.publisher, {
              kind: 'subscribed',
              subscriptionId: attempt.id,
            });
            return false;
          case 'again-now':
            return true;
        }
      })
      .orElse((failure) => {
        // Losing the lease is not a failure: whoever holds it now carries on.
        if (failure.kind === 'lease-lost') return okAsync(false);
        subscribing.set(
          declaration.publisher,
          afterSubscribingFailure(declaration.publisher, current, failure),
        );
        return okAsync(false);
      })
      .andThen((again) =>
        again && rounds > 0 ? ensureOne(declaration, rounds - 1, lease) : okAsync(undefined),
      );
  }

  function ensureSubscribed(lease: LeaseGuard = noLeaseRequired): ResultAsync<void, StoreFailure> {
    return ResultAsync.combine(
      config.subscriptions.map((declaration) => ensureOne(declaration, 1, lease)),
    ).map(() => undefined);
  }

  // ------------------------------------------------------------ receiving

  function parseBatch(
    body: unknown,
  ): Result<
    { readonly subscriptionId: string; readonly events: readonly LoggedEvent[] },
    ReceiveRefusal
  > {
    const invalid = (problem: string) =>
      err<never, ReceiveRefusal>({ kind: 'invalid-batch', problem });
    if (typeof body !== 'object' || body === null) return invalid('the body is not a JSON object');
    const { subscription, events } = body as Record<string, unknown>;
    if (typeof subscription !== 'string') return invalid('subscription is missing');
    if (!Array.isArray(events)) return invalid('events is not an array');
    if (events.length > MAX_BATCH_SIZE) return invalid(`more than ${MAX_BATCH_SIZE} events`);
    const parsed: LoggedEvent[] = [];
    for (const raw of events) {
      const event = parseEnvelope(raw);
      if (event.isErr()) return invalid(event.error.problem);
      const previous = parsed[parsed.length - 1];
      if (previous !== undefined && event.value.position <= previous.position)
        return invalid('the events are not in increasing order of position');
      parsed.push(event.value);
    }
    return ok({ subscriptionId: subscription, events: parsed });
  }

  function checkEvent(
    caller: string,
    subscription: SubscriberSubscription,
    event: LoggedEvent,
  ): ResultAsync<void, ReceiveRefusal> {
    if (event.source !== caller)
      return errAsync({
        kind: 'invalid-batch',
        problem: `event ${event.position} comes from ${event.source}`,
      });
    const declared = eventTypeOf(subscription.publisher, event.type);
    if (declared === undefined || !subscription.types.includes(event.type))
      return errAsync({
        kind: 'type-not-in-subscription',
        position: event.position,
        type: event.type,
      });
    return validateAgainstSchema(event.type, declared.schema, event.data)
      .map(() => undefined)
      .mapErr((violation) => ({
        kind: 'event-does-not-satisfy-schema' as const,
        position: event.position,
        type: event.type,
        where: violation.where,
      }));
  }

  function receive(
    caller: string,
    body: unknown,
  ): ResultAsync<Result<{ readonly acceptedUpTo: number }, ReceiveRefusal>, StoreFailure> {
    const batch = parseBatch(body);
    if (batch.isErr()) return okAsync(err(batch.error));
    const { subscriptionId, events } = batch.value;
    return store.findSubscriptionById(subscriptionId).andThen((subscription) => {
      if (subscription === undefined)
        return okAsync(err({ kind: 'subscription-not-found' as const }));
      if (subscription.publisher !== caller)
        return okAsync(err({ kind: 'not-your-subscription' as const }));
      return ResultAsync.combine(events.map((event) => checkEvent(caller, subscription, event)))
        .map((): ReceiveRefusal | undefined => undefined)
        .orElse((refusal) => okAsync<ReceiveRefusal | undefined, never>(refusal))
        .andThen((refused) => {
          if (refused !== undefined)
            return okAsync(err<{ readonly acceptedUpTo: number }, ReceiveRefusal>(refused));
          return store.receiveEvents(subscriptionId, events).map((received) => {
            switch (received.kind) {
              case 'unknown-subscription':
                return err<{ readonly acceptedUpTo: number }, ReceiveRefusal>({
                  kind: 'subscription-not-found',
                });
              case 'received':
                for (const listener of listeners) listener();
                return ok({ acceptedUpTo: received.acceptedUpTo });
            }
          });
        });
    });
  }

  // ------------------------------------------------------------ processing

  type Processed = { readonly kind: 'empty' } | { readonly kind: 'processed' };

  function processOldest(
    subscription: SubscriberSubscription,
  ): ResultAsync<
    Processed,
    | ProcessingFailure
    | { readonly kind: 'failed-at'; readonly position: number; readonly failure: ProcessingFailure }
  > {
    return store.transaction((transaction) =>
      store.oldestInboxEvent(transaction, subscription.id).andThen(
        (
          event,
        ): ResultAsync<
          Processed,
          | ProcessingFailure
          | {
              readonly kind: 'failed-at';
              readonly position: number;
              readonly failure: ProcessingFailure;
            }
        > => {
          if (event === undefined) return okAsync({ kind: 'empty' });
          const declared = eventTypeOf(subscription.publisher, event.type);
          const failedAt = (failure: ProcessingFailure) => ({
            kind: 'failed-at' as const,
            position: event.position,
            failure,
          });
          if (declared === undefined)
            return errAsync(
              failedAt({
                kind: 'unexpected',
                reason: `no handler is declared for ${event.type}`,
              }),
            );
          return validateAgainstSchema(event.type, declared.schema, event.data)
            .mapErr(failedAt)
            .andThen((data) =>
              continueTrace(event.traceparent, () =>
                runHandler(
                  declared,
                  {
                    type: event.type,
                    subject: event.subject,
                    subjectVersion: event.subjectVersion,
                    data,
                    origin: {
                      kind: 'event',
                      id: event.id,
                      source: event.source,
                      time: event.time,
                      position: event.position,
                    },
                  },
                  transaction,
                ),
              ).mapErr(failedAt),
            )
            .andThen(() => store.deleteInboxEvent(transaction, subscription.id, event.position))
            .map(() => ({ kind: 'processed' as const }));
        },
      ),
    );
  }

  function saveProcessing(
    subscription: SubscriberSubscription,
  ): ResultAsync<boolean, StoreFailure> {
    return store
      .saveSubscription({ ...subscription, revision: subscription.revision + 1 })
      .map((saved) => saved === 'saved');
  }

  function failProcessing(
    subscription: SubscriberSubscription,
    health: QueueHealth,
    position: number | undefined,
    failure: ProcessingFailure,
  ): ResultAsync<void, StoreFailure> {
    const now = clock.now();
    const message = describe(failure);
    const next = afterFailure(health, { class: classify(failure), message }, now);
    switch (next.kind) {
      case 'retry':
        return saveProcessing({
          ...subscription,
          processing: { kind: 'running', health: next.health },
        }).map(() => undefined);
      case 'stop':
        return saveProcessing({
          ...subscription,
          processing: { kind: 'stopped', stoppedAt: now, lastError: next.lastError },
        }).map((saved) => {
          if (saved)
            report(
              reporter,
              {
                kind: 'processing-stopped',
                subscriptionId: subscription.id,
                publisher: subscription.publisher,
                position: position ?? subscription.lastReceivedPosition,
                lastError: next.lastError,
              },
              originOf(failure),
            );
        });
    }
  }

  function processInbox(
    subscription: SubscriberSubscription,
    health: QueueHealth,
    remaining: number,
    lease: LeaseGuard,
  ): ResultAsync<void, StoreFailure> {
    if (remaining === 0) return okAsync(undefined);
    // Never two processors on one inbox: stop as soon as another instance has the lease.
    return lease
      .stillHeld()
      .andThen((held) =>
        held ? processNext(subscription, health, remaining, lease) : okAsync(undefined),
      );
  }

  function processNext(
    subscription: SubscriberSubscription,
    health: QueueHealth,
    remaining: number,
    lease: LeaseGuard,
  ): ResultAsync<void, StoreFailure> {
    return processOldest(subscription)
      .andThen((processed): ResultAsync<void, StoreFailure> => {
        const recovered =
          health.kind === 'retrying'
            ? saveProcessing({
                ...subscription,
                processing: { kind: 'running', health: { kind: 'healthy' } },
              }).map(() => undefined)
            : okAsync<void, StoreFailure>(undefined);
        switch (processed.kind) {
          case 'empty':
            return recovered;
          case 'processed':
            return health.kind === 'retrying'
              ? recovered.andThen(() =>
                  store
                    .findSubscriptionById(subscription.id)
                    .andThen((fresh) =>
                      fresh === undefined || fresh.processing.kind !== 'running'
                        ? okAsync(undefined)
                        : processInbox(fresh, fresh.processing.health, remaining - 1, lease),
                    ),
                )
              : processInbox(subscription, health, remaining - 1, lease);
        }
      })
      .orElse((failure) => {
        switch (failure.kind) {
          case 'failed-at':
            return failProcessing(subscription, health, failure.position, failure.failure);
          case 'store-failure':
          case 'transient':
          case 'permanent':
          case 'schema-violation':
          case 'handler-threw':
          case 'unexpected':
            return failProcessing(subscription, health, undefined, failure);
        }
      });
  }

  function processSubscription(
    subscription: SubscriberSubscription,
    lease: LeaseGuard,
  ): ResultAsync<void, StoreFailure> {
    const now = clock.now();
    switch (subscription.processing.kind) {
      case 'stopped':
        return okAsync(undefined);
      case 'running': {
        const { health } = subscription.processing;
        if (longFailureDue(health, now) && health.kind === 'retrying') {
          return saveProcessing({
            ...subscription,
            processing: { kind: 'running', health: markLongFailureReported(health) },
          }).map((saved) => {
            if (saved)
              report(reporter, {
                kind: 'processing-failing-for-an-hour',
                subscriptionId: subscription.id,
                publisher: subscription.publisher,
                failingSince: health.failingSince,
                lastError: health.lastError,
              });
          });
        }
        if (!isDue(health, now)) return okAsync(undefined);
        return processInbox(subscription, health, MAX_EVENTS_PER_PASS, lease);
      }
    }
  }

  function processPending(lease: LeaseGuard = noLeaseRequired): ResultAsync<void, StoreFailure> {
    return store
      .listSubscriptions()
      .andThen((subscriptions) =>
        ResultAsync.combine(
          subscriptions.map((subscription) => processSubscription(subscription, lease)),
        ),
      )
      .map(() => undefined);
  }

  // ------------------------------------------------------------ command line

  function status(): ResultAsync<readonly SubscriberSubscriptionReport[], StoreFailure> {
    return store
      .listSubscriptions()
      .andThen((subscriptions) =>
        ResultAsync.combine(
          subscriptions.map((subscription) =>
            store.inboxSummary(subscription.id).map((inbox) => ({ subscription, inbox })),
          ),
        ),
      );
  }

  function resume(
    id: string,
  ): ResultAsync<'resumed' | 'not-found' | 'not-stopped' | 'changed-meanwhile', StoreFailure> {
    return store.findSubscriptionById(id).andThen((subscription) => {
      if (subscription === undefined) return okAsync('not-found' as const);
      if (subscription.processing.kind !== 'stopped') return okAsync('not-stopped' as const);
      return store
        .saveSubscription({
          ...subscription,
          revision: subscription.revision + 1,
          processing: { kind: 'running', health: { kind: 'healthy' } },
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

  function unsubscribe(
    id: string,
  ): ResultAsync<'deleted' | 'not-found', StoreFailure | CallFailure> {
    return store.findSubscriptionById(id).andThen((subscription) => {
      if (subscription === undefined) return okAsync('not-found' as const);
      return publisherClient
        .unsubscribe(subscription.publisher, subscription.id)
        .orElse((failure): ResultAsync<'deleted' | 'not-found', CallFailure> =>
          // The publisher no longer knows it, or it is someone else's: the local copy goes either way.
          failure.kind === 'refused' && (failure.status === 404 || failure.status === 403)
            ? okAsync('not-found')
            : errAsync(failure),
        )
        .andThen(() => store.deleteSubscription(id, MAX_DISCARDED_EVENTS_REPORTED))
        .map(function reportWhatItDiscarded(deleted): 'deleted' | 'not-found' {
          switch (deleted.kind) {
            case 'not-found':
              return 'not-found';
            case 'deleted':
              reportDiscarded(
                id,
                subscription.publisher,
                { kind: 'unsubscribed' },
                deleted.discarded,
              );
              return 'deleted';
          }
        });
    });
  }

  return {
    application: config.application,
    ensureSubscribed,
    subscribingStates: () => subscribing,
    availability: function availability() {
      return store.listSubscriptions().map(function situationsOf(subscriptions) {
        const now = clock.now();
        return [
          ...subscriptions.flatMap((subscription) => subscriberSituations(subscription, now)),
          ...[...subscribing].flatMap(([publisher, state]) =>
            subscribingSituations(publisher, state, now),
          ),
        ];
      });
    },
    receive,
    processPending,
    onReceived: (listener) => {
      listeners.push(listener);
    },
    status,
    resume,
    unsubscribe,
  };
}
