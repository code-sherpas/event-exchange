import { ResultAsync, err, ok, okAsync, type Result } from 'neverthrow';
import type {
  AvailabilitySignal,
  CallerIdentifier,
  Clock,
  CredentialProvider,
  FailureReporter,
  IdGenerator,
  LeaseStore,
  PublisherStore,
  StoreFailure,
  SubscriberStore,
} from './ports.js';
import {
  createPublisher,
  type ConfigurationError,
  type PublishedEventType,
  type Publisher,
  type RetiredTypeStillSubscribed,
} from './publisher.js';
import { createSubscriber, type Subscriber, type SubscriptionDeclaration } from './subscriber.js';
import { createRunner, type Runner } from './runner.js';
import {
  DEFAULT_MAX_REQUEST_BODY_BYTES,
  createBoundedRequestHandler,
  type RequestHandler,
} from './http/server.js';
import { createHttpPublisherClient, createHttpSubscriberClient } from './http/client.js';
import {
  DEFAULT_MAX_DISCARDED_BODY_BYTES,
  MAX_DISCARD_MS,
  createNodeListener,
  type toNodeListener,
} from './http/node.js';
import { joinUrl, routes } from './http/routes.js';
import { runCommandLine, type CommandLineOutcome } from './cli.js';
import { createAvailabilityBeat } from './beat.js';
import { randomIds, systemClock } from './defaults.js';

export interface EventExchangeConfig<Transaction> {
  /** This application's name, as Application Type Names gives it. */
  readonly application: string;
  /** The path prefix of this application's base URL, such as `/event-exchange`. */
  readonly basePath: string;
  readonly callerIdentifier: CallerIdentifier;
  readonly credentials: CredentialProvider;
  readonly reporter: FailureReporter;
  readonly leases: LeaseStore;
  /**
   * Where this application says, once a minute, whether its event exchange needs a person —
   * `createHeartbeatSignal` from `@code-sherpas/event-exchange-heartbeat`. Left out, nothing is
   * signalled: for tests and local development. Decided by David on 2026-12-11.
   */
  readonly availability?: AvailabilitySignal;
  readonly publisher?: {
    readonly eventTypes: readonly PublishedEventType[];
    readonly allowList: Readonly<Record<string, readonly string[]>>;
    /** Only for tests and local development: accept subscribers over plain HTTP. */
    readonly allowHttpDeliveryUrls?: boolean;
    /**
     * How long, in milliseconds, an event is kept once every subscription of its type has
     * accepted it, counted from when it was recorded. 30 days when left out
     * (`DEFAULT_RETENTION_MS`). It is how long the content of an event a subscriber discarded can
     * still be recovered from the log, and how long the personal data events carry lives there:
     * raising it keeps that data longer. The daily job can add up to a day. Anything but a
     * positive whole number up to `MAX_RETENTION_MS` (719,162 days, so the cutoff is always a valid
     * date) makes `createEventExchange` fail with `invalid-configuration`.
     */
    readonly retentionMs?: number;
    readonly store: PublisherStore<Transaction>;
  };
  readonly subscriber?: {
    /** This application's base URL, as its publishers reach it. */
    readonly baseUrl: string;
    /** Each publisher's base URL, from the environment. */
    readonly publishers: Readonly<Record<string, string>>;
    readonly subscriptions: readonly SubscriptionDeclaration<Transaction>[];
    readonly store: SubscriberStore<Transaction>;
  };
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  readonly intervalMs?: number;
  readonly httpTimeoutMs?: number;
  /**
   * The largest request body, in bytes, this application's routes read; larger is refused
   * with 413. 16 MiB when left out (`DEFAULT_MAX_REQUEST_BODY_BYTES`). A subscriber of a
   * publisher whose aggregates are large raises it, or that publisher's queue stops.
   * `nodeListener` lets up to four times it arrive, and never less than 64 MiB, dropping what a
   * route did not read before answering, so the caller receives the 413.
   */
  readonly maxRequestBodyBytes?: number;
  readonly fetch?: typeof fetch;
}

export interface EventExchange<Transaction> {
  readonly publisher: Publisher<Transaction> | undefined;
  readonly subscriber: Subscriber | undefined;
  /** Every route of the library, for a route handler that receives `Request`s (Next.js). */
  readonly handleRequest: RequestHandler;
  /**
   * The same, for Node's `http` and Express. A request it answers with a 500 is reported to
   * `reporter` as `request-failed`.
   */
  readonly nodeListener: ReturnType<typeof toNodeListener>;
  /**
   * Starts the runners. Refuses while a type no longer published still has subscribers,
   * naming them, so retiring a type cannot strand a subscription.
   */
  start(): ResultAsync<void, RetiredTypeStillSubscribed | StoreFailure>;
  stop(): Promise<void>;
  commandLine(args: readonly string[]): Promise<CommandLineOutcome>;
  /** The runners, for tests that drive passes one at a time. */
  readonly runners: {
    readonly publisher: Runner | undefined;
    readonly subscriber: Runner | undefined;
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function checkMaxRequestBodyBytes(value: number | undefined): Result<void, ConfigurationError> {
  if (value === undefined || (Number.isSafeInteger(value) && value > 0)) return ok(undefined);
  return err({
    kind: 'invalid-configuration',
    problems: [`maxRequestBodyBytes must be a positive whole number of bytes, not ${value}`],
  });
}

export function createEventExchange<Transaction>(
  config: EventExchangeConfig<Transaction>,
): Result<EventExchange<Transaction>, ConfigurationError> {
  const checked = checkMaxRequestBodyBytes(config.maxRequestBodyBytes);
  if (checked.isErr()) return err(checked.error);
  const http = {
    credentials: config.credentials,
    ...(config.httpTimeoutMs === undefined ? {} : { timeoutMs: config.httpTimeoutMs }),
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
  };
  const shared = {
    application: config.application,
    reporter: config.reporter,
    ...(config.clock === undefined ? {} : { clock: config.clock }),
  };

  let publisher: Publisher<Transaction> | undefined;
  if (config.publisher !== undefined) {
    const created = createPublisher({
      ...shared,
      ...(config.ids === undefined ? {} : { ids: config.ids }),
      eventTypes: config.publisher.eventTypes,
      allowList: config.publisher.allowList,
      ...(config.publisher.allowHttpDeliveryUrls === undefined
        ? {}
        : { allowHttpDeliveryUrls: config.publisher.allowHttpDeliveryUrls }),
      ...(config.publisher.retentionMs === undefined
        ? {}
        : { retentionMs: config.publisher.retentionMs }),
      store: config.publisher.store,
      subscriberClient: createHttpSubscriberClient(http),
    });
    if (created.isErr()) return err(created.error);
    publisher = created.value;
  }

  let subscriber: Subscriber | undefined;
  if (config.subscriber !== undefined) {
    const missing = config.subscriber.subscriptions
      .map((declaration) => declaration.publisher)
      .filter((name) => config.subscriber?.publishers[name] === undefined);
    if (missing.length > 0)
      return err({
        kind: 'invalid-configuration',
        problems: missing.map((name) => `no base URL is configured for the publisher "${name}"`),
      });
    const created = createSubscriber({
      ...shared,
      deliveryUrl: joinUrl(config.subscriber.baseUrl, routes.deliveries),
      subscriptions: config.subscriber.subscriptions,
      store: config.subscriber.store,
      publisherClient: createHttpPublisherClient({
        ...http,
        publishers: config.subscriber.publishers,
      }),
    });
    if (created.isErr()) return err(created.error);
    subscriber = created.value;
  }

  const beat =
    config.availability === undefined
      ? undefined
      : createAvailabilityBeat({
          application: config.application,
          signal: config.availability,
          reporter: config.reporter,
          clock: config.clock ?? systemClock,
          situations: [
            ...(publisher === undefined ? [] : [publisher.availability]),
            ...(subscriber === undefined ? [] : [subscriber.availability]),
          ],
        });
  // An application that publishes and subscribes runs both runners in the same instance —
  // both hold both leases, as one holder — so the one that signals sees what both see.
  const playsBothRoles = publisher !== undefined && subscriber !== undefined;
  const runnerShared = {
    leases: config.leases,
    reporter: config.reporter,
    ...(config.clock === undefined ? {} : { clock: config.clock }),
    ...(config.ids === undefined ? {} : { ids: config.ids }),
    ...(config.intervalMs === undefined ? {} : { intervalMs: config.intervalMs }),
    ...(playsBothRoles
      ? {
          leaseNames: ['event-exchange-publisher', 'event-exchange-subscriber'],
          holder: (config.ids ?? randomIds).uuid(),
        }
      : {}),
  };
  // The signal is given by one runner only: the subscriber's when there is one.
  const signal = beat === undefined ? {} : { signal: beat.beat };
  const publisherRunner =
    publisher === undefined
      ? undefined
      : createRunner({
          ...runnerShared,
          role: 'publisher',
          ...(subscriber === undefined ? signal : {}),
          steps: [publisher.deliverPending],
          periodicJobs: [
            {
              name: 'delete-delivered-events',
              everyMs: DAY_MS,
              run: publisher.deleteDeliveredEvents,
            },
          ],
        });
  const subscriberRunner =
    subscriber === undefined
      ? undefined
      : createRunner({
          ...runnerShared,
          role: 'subscriber',
          ...signal,
          steps: [subscriber.ensureSubscribed, subscriber.processPending],
        });
  if (publisherRunner !== undefined) publisher?.onRecorded(publisherRunner.wake);
  if (subscriberRunner !== undefined) subscriber?.onReceived(subscriberRunner.wake);

  const maxRequestBodyBytes = config.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  const handleRequest = createBoundedRequestHandler(
    {
      basePath: config.basePath,
      callerIdentifier: config.callerIdentifier,
      ...(publisher === undefined ? {} : { publisher }),
      ...(subscriber === undefined ? {} : { subscriber }),
    },
    maxRequestBodyBytes,
  );
  // A body over the limit is let arrive, and dropped, up to four times the limit — so the
  // caller receives the 413 — and never less than what `toNodeListener` lets arrive on its own.
  const maxDiscardedBodyBytes = Math.max(DEFAULT_MAX_DISCARDED_BODY_BYTES, 4 * maxRequestBodyBytes);

  return ok({
    publisher,
    subscriber,
    handleRequest,
    nodeListener: createNodeListener(handleRequest, config.reporter, {
      maxBodyBytes: maxDiscardedBodyBytes,
      maxMs: MAX_DISCARD_MS,
    }),
    start() {
      const checked: ResultAsync<void, RetiredTypeStillSubscribed | StoreFailure> =
        publisher === undefined ? okAsync(undefined) : publisher.checkNoRetiredTypeIsSubscribed();
      return checked.map(() => {
        publisherRunner?.start();
        subscriberRunner?.start();
      });
    },
    async stop() {
      // Both passes end before any lease is handed back: they may share them.
      await Promise.all([publisherRunner?.halt(), subscriberRunner?.halt()]);
      await Promise.all([publisherRunner?.release(), subscriberRunner?.release()]);
    },
    commandLine: (args) =>
      runCommandLine(args, {
        ...(publisher === undefined ? {} : { publisher }),
        ...(subscriber === undefined ? {} : { subscriber }),
        ...(beat === undefined ? {} : { availability: beat }),
        application: config.application,
        ...(config.clock === undefined ? {} : { clock: config.clock }),
      }),
    runners: { publisher: publisherRunner, subscriber: subscriberRunner },
  });
}
