import { ResultAsync, okAsync } from 'neverthrow';
import type {
  DiscardedEvent,
  DiscardedInbox,
  EventToAppend,
  InboxSummary,
  LeaseStore,
  LoggedEvent,
  ProcessingStatus,
  PublisherStore,
  PublisherSubscription,
  PublisherSubscriptionStatus,
  QueueHealth,
  SaveOutcome,
  StoreFailure,
  SubscriberStore,
  SubscriberSubscription,
} from '@code-sherpas/event-exchange';
import {
  run,
  toDate,
  toNumber,
  toOptionalDate,
  toStringArray,
  type PostgresDatabase,
  type SqlExecutor,
} from './database.js';

/*
 * The library's storage in PostgreSQL. It only translates between the library's types
 * and the tables of the `event_exchange` schema (see migrations/): every decision is the
 * library's.
 */

/** The key of the transaction-scoped lock that orders the log's positions. */
const LOG_LOCK = 'event_exchange.published_event';

type Row = Record<string, unknown>;

const EVENT_COLUMNS = 'position, id, type, subject, subject_version, time, traceparent, data';

function toEvent(row: Row, source: string): LoggedEvent {
  return {
    id: String(row['id']),
    source,
    type: String(row['type']),
    subject: String(row['subject']),
    subjectVersion: toNumber(row['subject_version']),
    time: toDate(row['time']),
    position: toNumber(row['position']),
    traceparent: String(row['traceparent']),
    data: row['data'],
  };
}

function toDiscardedEvent(row: Row): DiscardedEvent {
  return {
    publisher: String(row['source']),
    type: String(row['type']),
    id: String(row['id']),
    subject: String(row['subject']),
    position: toNumber(row['position']),
  };
}

function toHealth(row: Row): QueueHealth {
  if (row['failing_since'] === null || row['failing_since'] === undefined)
    return { kind: 'healthy' };
  return {
    kind: 'retrying',
    failingSince: toDate(row['failing_since']),
    nextAttemptAt: toDate(row['next_attempt_at']),
    transientFailures: toNumber(row['transient_failures']),
    permanentFailures: toNumber(row['permanent_failures']),
    lastError: String(row['last_error'] ?? ''),
    longFailureReported: row['long_failure_reported'] === true,
  };
}

/** The health and stop columns, in the order of the columns `failing_since`…`stopped_at`. */
function healthColumns(
  health: QueueHealth | undefined,
  stopped: { readonly stoppedAt: Date; readonly lastError: string } | undefined,
): unknown[] {
  const retrying = health?.kind === 'retrying' ? health : undefined;
  return [
    retrying?.failingSince.toISOString() ?? null,
    retrying?.nextAttemptAt.toISOString() ?? null,
    retrying?.transientFailures ?? 0,
    retrying?.permanentFailures ?? 0,
    retrying?.longFailureReported ?? false,
    retrying?.lastError ?? stopped?.lastError ?? null,
    stopped?.stoppedAt.toISOString() ?? null,
  ];
}

const HEALTH_PARAMETERS = (from: number) =>
  `$${from}::timestamptz, $${from + 1}::timestamptz, $${from + 2}::integer, $${from + 3}::integer, $${from + 4}::boolean, $${from + 5}::text, $${from + 6}::timestamptz`;

const HEALTH_ASSIGNMENTS = (from: number) =>
  `failing_since = $${from}::timestamptz, next_attempt_at = $${from + 1}::timestamptz,
   transient_failures = $${from + 2}::integer, permanent_failures = $${from + 3}::integer,
   long_failure_reported = $${from + 4}::boolean, last_error = $${from + 5}::text, stopped_at = $${from + 6}::timestamptz`;

// ------------------------------------------------------------------ publisher

function toPublisherStatus(row: Row): PublisherSubscriptionStatus {
  const state = row['state'];
  if (state === 'initial-copy')
    return { kind: 'initial-copy', staleReported: row['stale_reported'] === true };
  if (state === 'active') return { kind: 'active', health: toHealth(row) };
  if (state === 'stopped')
    return {
      kind: 'stopped',
      stoppedAt: toDate(row['stopped_at']),
      lastError: String(row['last_error'] ?? ''),
    };
  // The table's check constraint makes this unreachable; reaching it fails loudly.
  throw new Error(`unknown state ${String(state)}`);
}

function toPublisherSubscription(row: Row): PublisherSubscription {
  return {
    id: String(row['id']),
    subscriber: String(row['subscriber']),
    types: toStringArray(row['types']),
    deliveryUrl: String(row['delivery_url']),
    registeredAtPosition: toNumber(row['registered_at_position']),
    acceptedUpTo: toNumber(row['accepted_up_to']),
    createdAt: toDate(row['created_at']),
    revision: toNumber(row['revision']),
    status: toPublisherStatus(row),
  };
}

function publisherStatusColumns(status: PublisherSubscriptionStatus): unknown[] {
  switch (status.kind) {
    case 'initial-copy':
      return ['initial-copy', status.staleReported, ...healthColumns(undefined, undefined)];
    case 'active':
      return ['active', false, ...healthColumns(status.health, undefined)];
    case 'stopped':
      return ['stopped', false, ...healthColumns(undefined, status)];
  }
}

/**
 * Reading a row the library wrote with a state it does not know is a broken invariant,
 * not a transient failure; it is still returned as a store failure, so it is retried and
 * reported if it lasts, never silently skipped.
 */
function mapRows<T>(
  operation: string,
  rows: readonly Row[],
  map: (row: Row) => T,
): ResultAsync<T[], StoreFailure> {
  return ResultAsync.fromThrowable(
    async () => rows.map(map),
    (cause): StoreFailure => ({ kind: 'store-failure', operation, cause }),
  )();
}

export function createPostgresPublisherStore<Transaction>(
  database: PostgresDatabase<Transaction>,
  options: { readonly application: string },
): PublisherStore<Transaction> {
  const { pool } = database;
  const source = options.application;

  function findWhere(column: 'id' | 'subscriber', value: string) {
    const operation = 'find a subscription';
    return run(
      pool,
      operation,
      `select * from event_exchange.publisher_subscription where ${column} = $1`,
      [value],
    )
      .andThen((rows) => mapRows(operation, rows, toPublisherSubscription))
      .map((subscriptions) => subscriptions[0]);
  }

  return {
    appendEvents(transaction: Transaction, events: readonly EventToAppend[]) {
      const executor: SqlExecutor = database.within(transaction);
      // The lock is held until the transaction ends, so a position is never committed
      // before a smaller one that is still in flight: positions commit in order.
      return run(
        executor,
        'lock the log',
        'select 1 as locked from pg_advisory_xact_lock(hashtext($1))',
        [LOG_LOCK],
      ).andThen(() =>
        events.reduce<ResultAsync<LoggedEvent[], StoreFailure>>(
          (previous, event) =>
            previous.andThen((logged) =>
              run(
                executor,
                'append an event',
                `insert into event_exchange.published_event (${EVENT_COLUMNS})
                   values (nextval('event_exchange.published_event_position'), $1::uuid, $2, $3, $4::bigint, $5::timestamptz, $6, $7::jsonb)
                   returning position`,
                [
                  event.id,
                  event.type,
                  event.subject,
                  event.subjectVersion,
                  event.time.toISOString(),
                  event.traceparent,
                  JSON.stringify(event.data),
                ],
              ).map((rows) => [...logged, { ...event, position: toNumber(rows[0]?.['position']) }]),
            ),
          okAsync([]),
        ),
      );
    },

    highestPosition() {
      return run(
        pool,
        'read the highest position',
        'select coalesce(max(position), 0) as position from event_exchange.published_event',
      ).map((rows) => toNumber(rows[0]?.['position'] ?? 0));
    },

    readEventsAfter(position, types, limit) {
      return run(
        pool,
        'read events',
        `select ${EVENT_COLUMNS} from event_exchange.published_event
         where position > $1::bigint and type = any($2::text[]) order by position limit $3::integer`,
        [position, [...types], limit],
      ).map((rows) => rows.map((row) => toEvent(row, source)));
    },

    countEventsAfter(position, types) {
      return run(
        pool,
        'count events',
        `select count(*) as count, min(time) as oldest from event_exchange.published_event
         where position > $1::bigint and type = any($2::text[])`,
        [position, [...types]],
      ).map((rows) => ({
        count: toNumber(rows[0]?.['count'] ?? 0),
        oldest: toOptionalDate(rows[0]?.['oldest']),
      }));
    },

    deleteDeliveredEventsRecordedBefore(cutoff) {
      return run(
        pool,
        'delete delivered events',
        `with deleted as (
           delete from event_exchange.published_event event
           where event.time < $1::timestamptz
             and not exists (
               select 1 from event_exchange.publisher_subscription subscription
               where event.type = any(subscription.types) and subscription.accepted_up_to < event.position)
           returning 1)
         select count(*) as count from deleted`,
        [cutoff.toISOString()],
      ).map((rows) => toNumber(rows[0]?.['count'] ?? 0));
    },

    findSubscriptionById: (id) => findWhere('id', id),
    findSubscriptionBySubscriber: (subscriber) => findWhere('subscriber', subscriber),

    listSubscriptions() {
      const operation = 'list subscriptions';
      return run(
        pool,
        operation,
        'select * from event_exchange.publisher_subscription order by created_at, id',
      ).andThen((rows) => mapRows(operation, rows, toPublisherSubscription));
    },

    insertSubscription(subscription) {
      return run(
        pool,
        'insert a subscription',
        `insert into event_exchange.publisher_subscription
           (id, subscriber, types, delivery_url, registered_at_position, accepted_up_to, created_at, revision,
            state, stale_reported, failing_since, next_attempt_at, transient_failures, permanent_failures,
            long_failure_reported, last_error, stopped_at)
         values ($1::uuid, $2, $3::text[], $4, $5::bigint, $6::bigint, $7::timestamptz, $8::integer,
                 $9, $10::boolean, ${HEALTH_PARAMETERS(11)})
         on conflict (subscriber) do nothing
         returning id`,
        [
          subscription.id,
          subscription.subscriber,
          [...subscription.types],
          subscription.deliveryUrl,
          subscription.registeredAtPosition,
          subscription.acceptedUpTo,
          subscription.createdAt.toISOString(),
          subscription.revision,
          ...publisherStatusColumns(subscription.status),
        ],
      ).map((rows) =>
        rows.length === 1 ? ('inserted' as const) : ('subscriber-already-subscribed' as const),
      );
    },

    saveSubscription(subscription) {
      return run(
        pool,
        'save a subscription',
        `update event_exchange.publisher_subscription set
           delivery_url = $2, accepted_up_to = $3::bigint, revision = $4::integer,
           state = $5, stale_reported = $6::boolean, ${HEALTH_ASSIGNMENTS(7)}
         where id = $1::uuid and revision = $4::integer - 1
         returning id`,
        [
          subscription.id,
          subscription.deliveryUrl,
          subscription.acceptedUpTo,
          subscription.revision,
          ...publisherStatusColumns(subscription.status),
        ],
      ).andThen((rows): ResultAsync<SaveOutcome, StoreFailure> => {
        if (rows.length === 1) return okAsync('saved');
        return findWhere('id', subscription.id).map((found) =>
          found === undefined ? 'not-found' : 'changed-meanwhile',
        );
      });
    },

    deleteSubscription(id) {
      return run(
        pool,
        'delete a subscription',
        'delete from event_exchange.publisher_subscription where id = $1::uuid returning id',
        [id],
      ).map((rows) => (rows.length === 1 ? ('deleted' as const) : ('not-found' as const)));
    },
  };
}

// ------------------------------------------------------------------ subscriber

function toProcessing(row: Row): ProcessingStatus {
  const state = row['state'];
  if (state === 'running') return { kind: 'running', health: toHealth(row) };
  if (state === 'stopped')
    return {
      kind: 'stopped',
      stoppedAt: toDate(row['stopped_at']),
      lastError: String(row['last_error'] ?? ''),
    };
  // The table's check constraint makes this unreachable; reaching it fails loudly.
  throw new Error(`unknown state ${String(state)}`);
}

function toSubscriberSubscription(row: Row): SubscriberSubscription {
  return {
    id: String(row['id']),
    publisher: String(row['publisher']),
    types: toStringArray(row['types']),
    lastReceivedPosition: toNumber(row['last_received_position']),
    revision: toNumber(row['revision']),
    processing: toProcessing(row),
  };
}

function processingColumns(processing: ProcessingStatus): unknown[] {
  switch (processing.kind) {
    case 'running':
      return ['running', ...healthColumns(processing.health, undefined)];
    case 'stopped':
      return ['stopped', ...healthColumns(undefined, processing)];
  }
}

/** Carries the work's own failure out of a transaction it rolled back. */
class RolledBack<E> {
  constructor(readonly error: E) {}
}

export function createPostgresSubscriberStore<Transaction>(
  database: PostgresDatabase<Transaction>,
): SubscriberStore<Transaction> {
  const { pool } = database;

  function findWhere(column: 'id' | 'publisher', value: string) {
    const operation = 'find a subscription';
    return run(
      pool,
      operation,
      `select * from event_exchange.subscriber_subscription where ${column} = $1`,
      [value],
    )
      .andThen((rows) => mapRows(operation, rows, toSubscriberSubscription))
      .map((subscriptions) => subscriptions[0]);
  }

  function transaction<T, E>(
    work: (transaction: Transaction) => ResultAsync<T, E>,
  ): ResultAsync<T, E | StoreFailure> {
    return ResultAsync.fromPromise(
      database.transaction(async (opened) => {
        const result = await work(opened);
        // Rejecting is how the application's transaction is told to roll back.
        if (result.isErr()) throw new RolledBack(result.error);
        return result.value;
      }),
      (cause): E | StoreFailure =>
        cause instanceof RolledBack
          ? (cause.error as E)
          : { kind: 'store-failure', operation: 'run a transaction', cause },
    );
  }

  /**
   * Deletes a subscription whose row the caller has locked, and its inbox, returning how many
   * events the inbox held and the first `namedAtMost` in order of position: only those leave
   * the database, however many there were. An event being processed holds its row: this waits
   * for it, and does not count it once it was processed.
   */
  function deleteWithInbox(
    executor: SqlExecutor,
    id: string,
    namedAtMost: number,
    operation: string,
  ): ResultAsync<DiscardedInbox, StoreFailure> {
    return run(
      executor,
      operation,
      `with deleted as (
         delete from event_exchange.received_event where subscription_id = $1::uuid
         returning source, type, id, subject, position
       )
       select (select count(*) from deleted) as total, named.*
       from (select 1) as always
       left join lateral (
         select source, type, id, subject, position from deleted order by position limit $2
       ) as named on true
       order by named.position`,
      [id, namedAtMost],
    ).andThen((rows) =>
      run(
        executor,
        operation,
        'delete from event_exchange.subscriber_subscription where id = $1::uuid',
        [id],
      ).map((): DiscardedInbox => ({
        count: toNumber(rows[0]?.['total'] ?? 0),
        first: rows.filter((row) => row['position'] !== null).map(toDiscardedEvent),
      })),
    );
  }

  return {
    transaction,
    findSubscriptionByPublisher: (publisher) => findWhere('publisher', publisher),
    findSubscriptionById: (id) => findWhere('id', id),

    listSubscriptions() {
      const operation = 'list subscriptions';
      return run(
        pool,
        operation,
        'select * from event_exchange.subscriber_subscription order by publisher',
      ).andThen((rows) => mapRows(operation, rows, toSubscriberSubscription));
    },

    replaceSubscription(subscription, namedAtMost) {
      return transaction((opened) => {
        const executor = database.within(opened);
        return run(
          executor,
          'replace a subscription',
          // Locked, as receiving locks it, so nothing reaches its inbox once it is read.
          'select id from event_exchange.subscriber_subscription where publisher = $1 for update',
          [subscription.publisher],
        )
          .andThen((rows) => {
            const existing = rows[0];
            if (existing === undefined) return okAsync({ kind: 'inserted' as const });
            const replacedId = String(existing['id']);
            return deleteWithInbox(executor, replacedId, namedAtMost, 'replace a subscription').map(
              (discarded) => ({ kind: 'replaced' as const, replacedId, discarded }),
            );
          })
          .andThen((replaced) =>
            run(
              executor,
              'replace a subscription',
              `insert into event_exchange.subscriber_subscription
               (id, publisher, types, last_received_position, revision, state,
                failing_since, next_attempt_at, transient_failures, permanent_failures,
                long_failure_reported, last_error, stopped_at)
             values ($1::uuid, $2, $3::text[], $4::bigint, $5::integer, $6, ${HEALTH_PARAMETERS(7)})`,
              [
                subscription.id,
                subscription.publisher,
                [...subscription.types],
                subscription.lastReceivedPosition,
                subscription.revision,
                ...processingColumns(subscription.processing),
              ],
            ).map(() => replaced),
          );
      });
    },

    saveSubscription(subscription) {
      // The receiving mark is not written here: only receiving moves it.
      return run(
        pool,
        'save a subscription',
        `update event_exchange.subscriber_subscription set
           revision = $2::integer, state = $3, ${HEALTH_ASSIGNMENTS(4)}
         where id = $1::uuid and revision = $2::integer - 1
         returning id`,
        [subscription.id, subscription.revision, ...processingColumns(subscription.processing)],
      ).andThen((rows): ResultAsync<SaveOutcome, StoreFailure> => {
        if (rows.length === 1) return okAsync('saved');
        return findWhere('id', subscription.id).map((found) =>
          found === undefined ? 'not-found' : 'changed-meanwhile',
        );
      });
    },

    deleteSubscription(id, namedAtMost) {
      const operation = 'delete a subscription';
      return transaction((opened) => {
        const executor = database.within(opened);
        return run(
          executor,
          operation,
          // Locked, as receiving locks it, so nothing reaches its inbox once it is read.
          'select id from event_exchange.subscriber_subscription where id = $1::uuid for update',
          [id],
        ).andThen((rows) =>
          rows.length === 0
            ? okAsync({ kind: 'not-found' as const })
            : deleteWithInbox(executor, id, namedAtMost, operation).map((discarded) => ({
                kind: 'deleted' as const,
                discarded,
              })),
        );
      });
    },

    receiveEvents(subscriptionId, events) {
      return transaction((opened) => {
        const executor = database.within(opened);
        // Locking the subscription's row makes two deliveries of one subscription take turns.
        return run(
          executor,
          'receive events',
          'select last_received_position from event_exchange.subscriber_subscription where id = $1::uuid for update',
          [subscriptionId],
        ).andThen((rows) => {
          const locked = rows[0];
          if (locked === undefined) return okAsync({ kind: 'unknown-subscription' as const });
          const last = toNumber(locked['last_received_position']);
          const fresh = events.filter((event) => event.position > last);
          const acceptedUpTo = events.reduce(
            (highest, event) => Math.max(highest, event.position),
            last,
          );
          const inserted = fresh.reduce<ResultAsync<void, StoreFailure>>(
            (previous, event) =>
              previous.andThen(() =>
                run(
                  executor,
                  'store a received event',
                  `insert into event_exchange.received_event
                     (subscription_id, position, id, source, type, subject, subject_version, time, traceparent, data)
                   values ($1::uuid, $2::bigint, $3::uuid, $4, $5, $6, $7::bigint, $8::timestamptz, $9, $10::jsonb)`,
                  [
                    subscriptionId,
                    event.position,
                    event.id,
                    event.source,
                    event.type,
                    event.subject,
                    event.subjectVersion,
                    event.time.toISOString(),
                    event.traceparent,
                    JSON.stringify(event.data),
                  ],
                ).map(() => undefined),
              ),
            okAsync(undefined),
          );
          return inserted
            .andThen(() =>
              run(
                executor,
                'move the receiving mark',
                'update event_exchange.subscriber_subscription set last_received_position = $2::bigint where id = $1::uuid',
                [subscriptionId, acceptedUpTo],
              ),
            )
            .map(() => ({ kind: 'received' as const, acceptedUpTo }));
        });
      });
    },

    // Locked, as a second guard after the runner's lease: a second processor waits instead of
    // processing the same event. Not `skip locked`, which would take the next one, out of order.
    oldestInboxEvent(opened, subscriptionId) {
      return run(
        database.within(opened),
        'read the inbox',
        `select ${EVENT_COLUMNS}, source from event_exchange.received_event
         where subscription_id = $1::uuid order by position limit 1 for update`,
        [subscriptionId],
      ).map((rows) =>
        rows[0] === undefined ? undefined : toEvent(rows[0], String(rows[0]['source'])),
      );
    },

    deleteInboxEvent(opened, subscriptionId, position) {
      return run(
        database.within(opened),
        'delete from the inbox',
        'delete from event_exchange.received_event where subscription_id = $1::uuid and position = $2::bigint',
        [subscriptionId, position],
      ).map(() => undefined);
    },

    inboxSummary(subscriptionId) {
      return run(
        pool,
        'summarise the inbox',
        'select count(*) as count, min(time) as oldest from event_exchange.received_event where subscription_id = $1::uuid',
        [subscriptionId],
      ).map((rows): InboxSummary => ({
        count: toNumber(rows[0]?.['count'] ?? 0),
        oldest: toOptionalDate(rows[0]?.['oldest']),
      }));
    },
  };
}

// ------------------------------------------------------------------ lease

export function createPostgresLeaseStore(pool: SqlExecutor): LeaseStore {
  return {
    acquire(name, holder, until, now) {
      return run(
        pool,
        'acquire the lease',
        `insert into event_exchange.lease (name, holder, expires_at) values ($1, $2, $3::timestamptz)
         on conflict (name) do update set holder = excluded.holder, expires_at = excluded.expires_at
         where event_exchange.lease.holder = excluded.holder or event_exchange.lease.expires_at <= $4::timestamptz
         returning holder`,
        [name, holder, until.toISOString(), now.toISOString()],
      ).map((rows) => rows.length === 1);
    },
    release(name, holder) {
      return run(
        pool,
        'release the lease',
        'delete from event_exchange.lease where name = $1 and holder = $2',
        [name, holder],
      ).map(() => undefined);
    },
    claimPeriodicJob(name, now, notRunSince) {
      return run(
        pool,
        'claim a periodic job',
        `insert into event_exchange.periodic_job (name, last_run_at) values ($1, $2::timestamptz)
         on conflict (name) do update set last_run_at = excluded.last_run_at
         where event_exchange.periodic_job.last_run_at <= $3::timestamptz
         returning name`,
        [name, now.toISOString(), notRunSince.toISOString()],
      ).map((rows) => rows.length === 1);
    },
  };
}

// ------------------------------------------------------------------ access tokens

/** The shape `@code-sherpas/event-exchange-oauth2` asks for, to share its token. */
export interface StoredAccessToken {
  readonly ciphertext: string;
  readonly expiresAt: Date;
}

export function createPostgresAccessTokenCache(pool: SqlExecutor) {
  return {
    read(audience: string): ResultAsync<StoredAccessToken | undefined, StoreFailure> {
      return run(
        pool,
        'read an access token',
        'select ciphertext, expires_at from event_exchange.access_token where audience = $1',
        [audience],
      ).map((rows) =>
        rows[0] === undefined
          ? undefined
          : { ciphertext: String(rows[0]['ciphertext']), expiresAt: toDate(rows[0]['expires_at']) },
      );
    },
    write(audience: string, token: StoredAccessToken): ResultAsync<void, StoreFailure> {
      return run(
        pool,
        'write an access token',
        `insert into event_exchange.access_token (audience, ciphertext, expires_at) values ($1, $2, $3::timestamptz)
         on conflict (audience) do update set ciphertext = excluded.ciphertext, expires_at = excluded.expires_at`,
        [audience, token.ciphertext, token.expiresAt.toISOString()],
      ).map(() => undefined);
    },
    delete(audience: string): ResultAsync<void, StoreFailure> {
      return run(
        pool,
        'delete an access token',
        'delete from event_exchange.access_token where audience = $1',
        [audience],
      ).map(() => undefined);
    },
  };
}
