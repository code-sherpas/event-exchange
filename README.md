# event-exchange

Events between the applications of an organization, without a message broker. The
application that owns some data **records** an event in its own database, in the same
transaction as the change; the library **delivers** it, in order, to every application that
subscribed; the subscriber **stores** it and **processes** it apart, so its copy of the data
converges on the latest state whatever is repeated, late or down.

It implements the standard
[Application Collaboration](https://github.com/code-sherpas/software-development-standards/blob/main/application-collaboration.md).
This repository holds its technical documentation: how to install it, configure it and run it.

| Package                                                                       | What it is                                                                                                                                     |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@code-sherpas/event-exchange`](packages/event-exchange)                     | The core: recording, delivering, receiving, processing, the initial copy, retries, the HTTP routes and the command line. It knows no provider. |
| [`@code-sherpas/event-exchange-postgres`](packages/event-exchange-postgres)   | Storage in PostgreSQL, in a schema of its own, with SQL only: the application runs it through its own client.                                  |
| [`@code-sherpas/event-exchange-oauth2`](packages/event-exchange-oauth2)       | Authentication between applications with OAuth 2.0 client credentials, with a preset for Auth0.                                                |
| [`@code-sherpas/event-exchange-heartbeat`](packages/event-exchange-heartbeat) | The availability signal as a heartbeat, once a minute: what alerts when something needs a person, and resolves itself when it no longer does.  |

The transition tables and every operation's outcomes are in [docs/state-model.md](docs/state-model.md).

## How it works

```
publisher                                               subscriber
─────────                                               ──────────
operation ─┬─ change                                    POST /v1/subscriptions   ──▶  initial copy
           └─ record(event)  ── same transaction        GET  …/dump (pages)      ──▶  version rule
runner ── POST {subscriber}/v1/deliveries  ─────────▶   inbox (stored, then "accepted up to N")
          batches of ≤100, in order, one at a time      runner ── handler(event) + delete, one transaction
```

- **Recording** is the last step of a business operation, inside its transaction. Nothing goes
  over the network until it commits. A transaction-scoped lock makes positions commit in
  order; a rolled-back transaction leaves a gap, which is harmless.
- **An event** is CloudEvents 1.0 in JSON with three extensions: `position` (its place in the
  publisher's log), `subjectversion` (the aggregate's version) and `traceparent` (W3C Trace
  Context). Its `data` is the whole state of the aggregate; a deletion carries the id and the
  version.
- **Subscribing** is declared in the subscriber's code and requested at start; asking again
  changes nothing. A new subscription takes the **initial copy** — the current state, page by
  page — then **activates**, and delivery starts from the moment it was registered. Rebuilding
  a copy is unsubscribing and subscribing again. A subscription that only **reacts** — that
  keeps no copy — declares `initialCopy: false`: it activates without reading the current
  state, and receives what happens from the moment it was registered.
- **The version rule**, for a subscription that keeps a copy: a handler stores what arrives only
  when its `subjectVersion` is greater than the one it holds. That is what makes the initial
  copy, repeats and late arrivals all end on the latest state. A handler that reacts tolerates a
  repeat in its effect instead, as «Reacting, without a copy» says.
- **Failures** are transient — retried without end, waiting 1 s doubling up to an hour — or
  permanent — retried five times in about thirty minutes, then that queue **stops** until
  someone resumes it. No event is ever skipped.
- **One runner** per application at a time, chosen by a lease in the database, looks for work
  about every second and wakes up at once when its own instance records or receives. A long
  pass renews the lease between batches and pages, and stops as soon as it has lost it.
- **Retention**: the publisher keeps an event accepted by every subscription of its type for 30
  days from when it was recorded, or the `retentionMs` it is given, and deletes it once a day
  after that; an event some subscriber has not accepted stays, however long it takes. The
  subscriber deletes what it processed.

## Installing

```sh
pnpm add @code-sherpas/event-exchange @code-sherpas/event-exchange-postgres @code-sherpas/event-exchange-oauth2 @code-sherpas/event-exchange-heartbeat neverthrow
```

Node 22 or later. The packages are built as ES modules and as CommonJS.

### The tables

Copy `node_modules/@code-sherpas/event-exchange-postgres/migrations/0001_event_exchange.sql`,
unchanged, into your own migrations after the last one — with Prisma, as
`prisma/migrations/<timestamp>_event_exchange_0001/migration.sql`. Each later migration of the
package is copied the same way, in order.

The tables live in the schema `event_exchange`, which your ORM does not manage. Measured with
Prisma 7.8 and 7.10: `prisma migrate dev`, `prisma migrate diff` and `prisma migrate status`
leave that schema alone and never propose to drop it. `prisma migrate reset`, and the reset of
a shadow database you configure yourself, empty only the schemas Prisma manages, which is why
the first migration starts by dropping `event_exchange` if it exists: the whole history then
replays. In production it runs once, before the schema exists.

## Configuring an application

The examples are two applications: `identity-web-service` publishes the users it owns, and
`alexandria-web-application` keeps a copy of them. Each block starts with the file it would be
and, when it belongs to only one of them, the application. Both use Prisma, with modules of
their own that the examples import and do not show: `src/prisma.ts` (the `PrismaClient`),
`src/environment.ts` (the environment, already validated, so every value is a string),
`src/error-tracking.ts`, and the business logic each one calls.

What can fail returns a `Result` or a `ResultAsync` from `neverthrow`, creating the exchange
and its credentials included: a misconfiguration is a value, and the application decides what
to do with it. `tests/readme/readme-examples.test.ts` compiles every TypeScript block of this
file against the packages, so those examples cannot drift from the code; the JSON of «The
routes» is checked by hand.

### Its database

The storage only speaks SQL through what you hand it. With Prisma:

```ts
// src/event-exchange/database.ts
import type { PostgresDatabase } from '@code-sherpas/event-exchange-postgres';
import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma.js';

export type Transaction = Prisma.TransactionClient;

export const eventExchangeDatabase: PostgresDatabase<Transaction> = {
  transaction: (work) => prisma.$transaction(work, { isolationLevel: 'ReadCommitted' }),
  within: (transaction) => ({
    query: (text, values) => transaction.$queryRawUnsafe(text, ...values),
  }),
  pool: { query: (text, values) => prisma.$queryRawUnsafe(text, ...values) },
};
```

### Publishing

```ts
// src/event-exchange/exchange.ts, in identity-web-service
import { ResultAsync, type Result } from 'neverthrow';
import {
  createEventExchange,
  type AvailabilitySignal,
  type ConfigurationError,
  type DumpPage,
  type DumpReadFailure,
  type EventExchange,
} from '@code-sherpas/event-exchange';
import {
  createPostgresAccessTokenCache,
  createPostgresLeaseStore,
  createPostgresPublisherStore,
} from '@code-sherpas/event-exchange-postgres';
import {
  createClientCredentialsProvider,
  createJwtCallerIdentifier,
  type InvalidKey,
} from '@code-sherpas/event-exchange-oauth2';
import {
  createHeartbeatSignal,
  type HeartbeatConfigurationError,
} from '@code-sherpas/event-exchange-heartbeat';
import { userChangedV1, userDeletedV1 } from '@code-sherpas/identity-web-service-events';
import { environment } from '../environment.js';
import { errorTrackingReporter } from './reporter.js';
import { prisma } from '../prisma.js';
import { eventExchangeDatabase, type Transaction } from './database.js';

/** The current state of every user, a page at a time, for a new subscription's initial copy. */
function readUsersPage(page: {
  readonly cursor: string | null;
  readonly limit: number;
}): ResultAsync<DumpPage, DumpReadFailure> {
  return ResultAsync.fromThrowable(
    () =>
      prisma.user.findMany({
        where: page.cursor === null ? {} : { id: { gt: page.cursor } },
        orderBy: { id: 'asc' },
        take: page.limit,
      }),
    (cause): DumpReadFailure => ({ kind: 'dump-read-failure', cause }),
  )().map(function toDumpPage(users): DumpPage {
    return {
      items: users.map((user) => ({
        subject: user.id,
        subjectVersion: user.version,
        data: { id: user.id, email: user.email },
      })),
      nextCursor: users.length < page.limit ? null : (users.at(-1)?.id ?? null),
    };
  });
}

export function createIdentityEventExchange(): Result<
  EventExchange<Transaction>,
  InvalidKey | HeartbeatConfigurationError | ConfigurationError
> {
  // Where it says, once a minute, whether anything needs a person: see «Alerts».
  return createHeartbeatSignal({ url: environment.EVENT_EXCHANGE_HEARTBEAT_URL }).andThen(
    (availability) => createIdentityExchangeSignallingTo(availability),
  );
}

function createIdentityExchangeSignallingTo(
  availability: AvailabilitySignal,
): Result<EventExchange<Transaction>, InvalidKey | ConfigurationError> {
  return createClientCredentialsProvider({
    issuer: environment.AUTH0_ISSUER,
    clientId: environment.EVENT_EXCHANGE_CLIENT_ID,
    clientSecret: environment.EVENT_EXCHANGE_CLIENT_SECRET,
    // The API identifier of each application this one calls: here, to deliver to it.
    audiences: { 'alexandria-web-application': environment.ALEXANDRIA_EVENT_EXCHANGE_AUDIENCE },
    cache: createPostgresAccessTokenCache(eventExchangeDatabase.pool),
    encryptionKey: environment.EVENT_EXCHANGE_TOKEN_KEY, // openssl rand -base64 32
  }).andThen((credentials) =>
    createEventExchange<Transaction>({
      application: 'identity-web-service',
      basePath: '/event-exchange',
      callerIdentifier: createJwtCallerIdentifier({
        issuer: environment.AUTH0_ISSUER,
        audience: environment.EVENT_EXCHANGE_AUDIENCE, // this application's API identifier
        // The client id of each application that calls this one, and its name.
        applications: { [environment.ALEXANDRIA_CLIENT_ID]: 'alexandria-web-application' },
      }),
      credentials,
      reporter: errorTrackingReporter, // see «What is reported»
      availability,
      leases: createPostgresLeaseStore(eventExchangeDatabase.pool),
      publisher: {
        eventTypes: [
          { type: 'user.changed.v1', schema: userChangedV1, dump: readUsersPage },
          // A deletion describes no state of its own: its initial copy is empty.
          { type: 'user.deleted.v1', schema: userDeletedV1 },
        ],
        // Who may receive what. Anything else is refused.
        allowList: { 'alexandria-web-application': ['user.changed.v1', 'user.deleted.v1'] },
        store: createPostgresPublisherStore(eventExchangeDatabase, {
          application: 'identity-web-service',
        }),
      },
    }),
  );
}

/** An `Error` in a failure's cause would otherwise print as `{}`. */
export function readableCause(_key: string, value: unknown): unknown {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return typeof value === 'bigint' ? value.toString() : value;
}

/** A misconfiguration stops the application from starting, saying what is wrong. */
export function failToStart(failure: unknown): never {
  throw new Error(`event-exchange cannot start: ${JSON.stringify(failure, readableCause)}`);
}

export const exchange = createIdentityEventExchange().match((created) => created, failToStart);
// `exchange.publisher` is undefined only when the configuration has no `publisher`.
export const publisher = exchange.publisher ?? failToStart('no publisher is configured');
```

`createClientCredentialsProvider` fails with `invalid-encryption-key` when the key is not 32
bytes in base64; `createEventExchange` fails with `invalid-configuration` and the list of
problems — for instance a name that is not an application name, a type without its major version, an allow
list that gives a type nobody publishes.

**How long the log keeps an event.** Once every subscription of its type has accepted an event,
the publisher keeps it for `publisher.retentionMs` from when it was recorded — 30 days
(`DEFAULT_RETENTION_MS`) when left out — and a job of the runner, once a day, deletes what has
passed it, so an event can stay up to a day longer. An event some subscription has not accepted
yet is never deleted, however old. That period is two things at once:

- **how long the content of an event a subscriber discarded can be recovered.** The subscriber
  keeps nothing it has processed, and an inbox it loses when its subscription is replaced or
  unsubscribed takes its events with it: from then on the publisher's log is the only place
  their data is, until the retention deletes them;
- **how long the personal data events carry lives in the log**, after the change that recorded
  it. There is no business maximum: raising `retentionMs` keeps that personal data longer, and
  the daily job can add up to a day to whatever is chosen.

A value that is not a positive whole number of milliseconds up to `MAX_RETENTION_MS` — 719,162
days, a technical bound that keeps the cutoff a valid date, not a business one — makes
`createEventExchange` fail with `invalid-configuration`.

A `dump` reads the current state of every aggregate of its type, a page at a time, ordered by
a cursor of your choice: `null` asks for the first page, and a `nextCursor` of `null` says
there are no more.

Each business operation records its events last, in its own transaction:

```ts
// src/event-exchange/record-user-changed.ts, in identity-web-service
import type { ResultAsync } from 'neverthrow';
import type { RecordFailure } from '@code-sherpas/event-exchange';
import type { User } from '../users/user.js';
import type { Transaction } from './database.js';
import { publisher } from './exchange.js';

export function recordUserChanged(
  transaction: Transaction,
  user: User,
): ResultAsync<void, RecordFailure> {
  return publisher.record(transaction, [
    {
      type: 'user.changed.v1',
      subject: user.id,
      subjectVersion: user.version,
      data: { id: user.id, email: user.email },
    },
  ]);
}
```

Declare an interface for it in your business logic and implement it with a function like this
one, rather than calling the library from the domain. When it fails — a type not published, an
invalid subject or version, data its schema refuses, the database — the operation fails too and
its transaction rolls back, so neither the change nor the event stays.

### Subscribing

```ts
// src/event-exchange/exchange.ts, in alexandria-web-application
import type { Result, ResultAsync } from 'neverthrow';
import {
  createEventExchange,
  handle,
  type ConfigurationError,
  type EventExchange,
  type HandlerFailure,
  type ReceivedState,
} from '@code-sherpas/event-exchange';
import {
  createPostgresAccessTokenCache,
  createPostgresLeaseStore,
  createPostgresSubscriberStore,
} from '@code-sherpas/event-exchange-postgres';
import {
  createClientCredentialsProvider,
  createJwtCallerIdentifier,
  type InvalidKey,
} from '@code-sherpas/event-exchange-oauth2';
import {
  userChangedV1,
  userDeletedV1,
  type UserChangedV1,
  type UserDeletedV1,
} from '@code-sherpas/identity-web-service-events';
import { environment } from '../environment.js';
import { errorTrackingReporter } from './reporter.js';
import { forgetPerson, keepPerson, type PeopleFailure } from '../people/people.js';
import { eventExchangeDatabase, type Transaction } from './database.js';

function toHandlerFailure(failure: PeopleFailure): HandlerFailure {
  switch (failure.kind) {
    case 'database-unavailable':
      return { kind: 'transient', reason: failure.message };
    case 'invalid-person':
      return { kind: 'permanent', reason: failure.message };
  }
}

function keepChangedUser(
  state: ReceivedState<UserChangedV1>,
  transaction: Transaction,
): ResultAsync<void, HandlerFailure> {
  return keepPerson(transaction, {
    id: state.data.id,
    email: state.data.email,
    version: state.subjectVersion,
  }).mapErr(toHandlerFailure);
}

function forgetDeletedUser(
  state: ReceivedState<UserDeletedV1>,
  transaction: Transaction,
): ResultAsync<void, HandlerFailure> {
  return forgetPerson(transaction, { id: state.subject, version: state.subjectVersion }).mapErr(
    toHandlerFailure,
  );
}

export function createAlexandriaEventExchange(): Result<
  EventExchange<Transaction>,
  InvalidKey | ConfigurationError
> {
  return createClientCredentialsProvider({
    issuer: environment.AUTH0_ISSUER,
    clientId: environment.EVENT_EXCHANGE_CLIENT_ID,
    clientSecret: environment.EVENT_EXCHANGE_CLIENT_SECRET,
    // Here, to subscribe and to take the initial copy.
    audiences: { 'identity-web-service': environment.IDENTITY_EVENT_EXCHANGE_AUDIENCE },
    cache: createPostgresAccessTokenCache(eventExchangeDatabase.pool),
    encryptionKey: environment.EVENT_EXCHANGE_TOKEN_KEY,
  }).andThen((credentials) =>
    createEventExchange<Transaction>({
      application: 'alexandria-web-application',
      basePath: '/event-exchange',
      callerIdentifier: createJwtCallerIdentifier({
        issuer: environment.AUTH0_ISSUER,
        audience: environment.EVENT_EXCHANGE_AUDIENCE,
        // Here, the publishers that deliver to this application.
        applications: { [environment.IDENTITY_CLIENT_ID]: 'identity-web-service' },
      }),
      credentials,
      reporter: errorTrackingReporter, // see «What is reported»
      leases: createPostgresLeaseStore(eventExchangeDatabase.pool),
      subscriber: {
        baseUrl: environment.EVENT_EXCHANGE_BASE_URL, // https://alexandria.example/event-exchange
        publishers: { 'identity-web-service': environment.IDENTITY_EVENT_EXCHANGE_URL },
        subscriptions: [
          {
            publisher: 'identity-web-service',
            eventTypes: [
              handle('user.changed.v1', userChangedV1, keepChangedUser),
              handle('user.deleted.v1', userDeletedV1, forgetDeletedUser),
            ],
          },
        ],
        store: createPostgresSubscriberStore(eventExchangeDatabase),
      },
    }),
  );
}

export function readableCause(_key: string, value: unknown): unknown {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return typeof value === 'bigint' ? value.toString() : value;
}

export function failToStart(failure: unknown): never {
  throw new Error(`event-exchange cannot start: ${JSON.stringify(failure, readableCause)}`);
}

export const exchange = createAlexandriaEventExchange().match((created) => created, failToStart);
```

`handle` types each handler after its schema: `state.data` is what the publisher's events
package says the type carries. A handler is a thin adapter: it translates the state into one
entry point of your business logic, runs in the same transaction that deletes the event from
the inbox, and returns `transient` for a failure that fixes itself — the database, something
from another publisher not there yet — or `permanent` for one that does not. A handler that
throws, or whose result rejects, is permanent. The entry point gives the same result for a
repeat: one that keeps a copy applies the version rule — it stores the state only when
`subjectVersion` is greater than the version it holds — and one that reacts checks whether the
fact already produced its effect, as «Reacting, without a copy» says. States from the initial copy go through the same handler
as events, with `origin.kind` set to `initial-copy`.

An application can publish and subscribe at once: give `createEventExchange` both `publisher`
and `subscriber`, with the audiences and the callers of both.

**The largest body it reads.** The routes read a request's body only up to
`maxRequestBodyBytes`, 16 MiB (`DEFAULT_MAX_REQUEST_BODY_BYTES`) when left out, and refuse a
larger one with 413 `body-too-large`: before reading any of it when `Content-Length` already
passes the limit, and otherwise as soon as what has arrived passes it. The largest body a
publisher sends is a delivery of 100 events, each with the whole state of its aggregate in an
envelope of about half a kilobyte, so 16 MiB leaves some 160 KiB of JSON per aggregate in a
full batch — dozens of times what an aggregate usually takes. **If a publisher's aggregates
are larger, the subscriber must raise the limit**: a 413 is permanent for the publisher, whose
queue to that subscriber stops after its retries with `refused with 413 body-too-large` as its
last error, reported and shown by `status`. Once the subscriber has raised it, resume that
queue in the publisher (`resume <subscription-id>`); nothing is skipped meanwhile. A value that
is not a positive whole number makes `createEventExchange` fail with `invalid-configuration`.

The publisher receives that 413 because of how `nodeListener` answers it. A publisher, like
`fetch`, sends the whole body before it reads the answer, and closing a connection while a body
is still arriving resets it: the publisher would see a broken connection — transient, retried
for hours — instead of the 413. So when a route answers before reading the whole body,
`nodeListener` lets the rest arrive and drops it, keeping none of it, and only then sends the
answer, with `Connection: close`. It lets at most four times `maxRequestBodyBytes` arrive in
all, and never less than 64 MiB, what `toNodeListener` lets arrive on its own — about half a
second at 1 Gbit/s, five at 100 Mbit/s — and it waits for the rest at most 15 seconds, what a
publisher waits for an answer. A larger body, or one whose rest takes longer, is not waited
for: the answer goes at once and the connection is closed behind it, so its sender may see the
connection broken instead of the 413 — and a publisher whose delivery takes longer than its own
15 seconds to send gives up before any answer, also as a broken connection. Either way the
queue keeps retrying it as transient, with «fetch failed» as its last error. When a handler
fails with the body unread, its 500 goes at once with `Connection: close`, without waiting for
the rest: both a 500 and a broken connection are retried. With `handleRequest`, the server that
hands it the `Request` — Next.js, a platform — decides what happens to a body left unread.

#### Reacting, without a copy

A subscription serves to keep a copy of the publisher's data — a projection — or to react, doing
something of your own when something happens there, or both. One that only reacts needs no
initial copy: a state that was already there when it subscribed is not a fact it was there to
react to. Declare it with `initialCopy: false` next to `publisher` and `eventTypes`, and put it in
`subscriptions` with the others; left out, it is `true`:

```ts
// src/event-exchange/billing-reactions.ts, in alexandria-web-application
import { errAsync, type ResultAsync } from 'neverthrow';
import {
  handle,
  type HandlerFailure,
  type ReceivedState,
  type SubscriptionDeclaration,
} from '@code-sherpas/event-exchange';
import { invoiceIssuedV1, type InvoiceIssuedV1 } from '@code-sherpas/billing-web-service-events';
import { scheduleReminder, type RemindersFailure } from '../reminders/reminders.js';
import type { Transaction } from './database.js';

function toReminderFailure(failure: RemindersFailure): HandlerFailure {
  switch (failure.kind) {
    case 'database-unavailable':
      return { kind: 'transient', reason: failure.message };
    case 'invalid-invoice':
      return { kind: 'permanent', reason: failure.message };
  }
}

// The entry point schedules one reminder per invoice, so a repeat changes nothing, and
// decides what a reminder for an invoice issued long ago still means.
function remindOfIssuedInvoice(
  state: ReceivedState<InvoiceIssuedV1>,
  transaction: Transaction,
): ResultAsync<void, HandlerFailure> {
  switch (state.origin.kind) {
    case 'event':
      return scheduleReminder(transaction, {
        id: state.data.id,
        dueOn: state.data.dueOn,
        issuedAt: state.origin.time,
      }).mapErr(toReminderFailure);
    case 'initial-copy':
      // Declared without the initial copy: reaching this fails loudly instead of reacting
      // to a state as if it had just happened.
      return errAsync({ kind: 'permanent', reason: 'a reaction received the initial copy' });
  }
}

export const billingReactions: SubscriptionDeclaration<Transaction> = {
  publisher: 'billing-web-service',
  eventTypes: [handle('invoice.issued.v1', invoiceIssuedV1, remindOfIssuedInvoice)],
  initialCopy: false,
};
```

- it is registered and activated at once, without reading the current state: its handlers never
  receive a state with `origin.kind` set to `initial-copy`, and they receive every event
  recorded from the moment the publisher registered it, also those recorded before it was
  activated;
- it decides how a subscription **starts**. A subscription already active stays as it is when a
  later deploy changes `initialCopy`: to take a copy for it, unsubscribe it, and it subscribes
  again at its next start. A restart that finds it still in initial copy follows what is declared then;
- when the publisher has a subscription the subscriber has lost — its database was reset — one
  that keeps a copy unsubscribes and subscribes again to rebuild it, and one that only reacts
  takes that subscription back as its own, so what the publisher still had pending for it is
  delivered and nothing from there on is skipped; what the lost database had received and not yet
  processed is gone with it.

Its handler is still a thin adapter, as above, but the version rule is for a copy: a reaction
tolerates a repeat in its effect, not by a version: before acting, its entry point
checks whether that fact already produced it — by the event's `origin.source` and `origin.id`,
recorded in the same transaction as the effect, or by a key of its own domain. It also decides
what it does with a fact that arrives late, comparing `origin.time` with its clock. A
subscription that both projects and reacts keeps the default, and its handler feeds the
reaction only with states whose `origin.kind` is `event`.

### Routes and start

Subscribers receive over HTTPS: a publisher refuses a delivery address over plain HTTP unless
`allowHttpDeliveryUrls` is set, which is only for tests and local development.

`handleRequest` takes a `Request` and answers a `Response`; `nodeListener` is the same for
Node's `http`. Both serve every route under `basePath`, so it must be where they are mounted:

```ts
// app/event-exchange/[...path]/route.ts, a Next.js route handler
import { exchange } from '../../../src/event-exchange/exchange.js';

export const GET = exchange.handleRequest;
export const POST = exchange.handleRequest;
export const DELETE = exchange.handleRequest;
```

```ts
// src/server.ts, Node's http
import { createServer } from 'node:http';
import { exchange } from './event-exchange/exchange.js';

createServer(exchange.nodeListener).listen(3000);
```

With Express, `app.use('/event-exchange', exchange.nodeListener)`, before any body parser such
as `express.json()`: the listener reads the request's body itself, and behind a parser that
has already read it every request with a body fails with a 500.

When `nodeListener` cannot answer — the handler throwing or rejecting, or a request Node
accepted that cannot become a `Request` — its 500 says only `internal-error` to the caller, and is reported to your
`reporter` as `request-failed`. `toNodeListener(handler, reporter)`, used on its own, takes the
reporter as its second argument; without one, it writes the failure to standard error, with the
class of what was thrown and not the error itself.

Start the runners once the application is up — in Next.js, from `register` in
`instrumentation.ts`:

```ts
// src/event-exchange/start.ts
import { exchange, failToStart } from './exchange.js';

export async function startEventExchange(): Promise<void> {
  await exchange.start().match(() => undefined, failToStart);
  process.once('SIGTERM', stopThenExit);
}

/** Stops the runners, then lets the signal end the process as it would have without this listener. */
function stopThenExit(): void {
  void exchange.stop().then(() => process.kill(process.pid, 'SIGTERM'));
}
```

`start` refuses while a type no longer published still has subscribers, naming them, and when
the database does not answer.

### The routes

The library calls these routes itself, and answers them: an application never calls them by
hand. They are here for whoever has to read a request in a log or a trace.

Every route hangs from the application's base URL — its origin and `basePath` — and every call
carries `Authorization: Bearer <access token>`, from the caller's `credentials`. Every body is
JSON, and every refusal is

```json
{ "error": { "code": "not-authorized", "message": "not authorized to receive: user.deleted.v1" } }
```

On every route, the caller can be refused before anything else: 401 with `missing-credentials`,
`malformed-token`, `invalid-token`, `expired-token`, `wrong-audience`, `person-token` or
`unknown-application`, or 503 `verifier-unavailable` when the keys cannot be fetched. A path
that is not a route answers 404 `unknown-route`, a route with another method 405
`method-not-allowed`, a body that is not JSON 400 `invalid-json`, one that cannot be read to
its end 400 `unreadable-body`, a body larger than `maxRequestBodyBytes` 413 `body-too-large`,
and a database that does not answer 503 `temporarily-unavailable`. A route of a role the
application does not play — a delivery to an application that subscribes to nothing — answers
404 `unknown-route`.

**Subscribe** — on the publisher, `POST /v1/subscriptions`:

```json
{
  "types": ["user.changed.v1", "user.deleted.v1"],
  "deliveryUrl": "https://alexandria.example/event-exchange/v1/deliveries"
}
```

Answers 201 `{ "id": "<subscription id>", "state": "initial-copy" }` when it creates the
subscription, and 200 with its `id` and `state` (`initial-copy`, `active` or `stopped`) when
the caller already had one with those types; a different `deliveryUrl` then replaces the one
it had. Refused with 400 `invalid-request` (not that shape, no types, a `deliveryUrl` that is
not HTTPS), 400 `unknown-type` (not published here), 403 `not-authorized` (the allow list does
not give it those types) and 409 `different-types` (it is subscribed to others: unsubscribe
first).

**Unsubscribe** — on the publisher, `DELETE /v1/subscriptions/{id}`, no body. Answers 204.
Refused with 404 `subscription-not-found` and 403 `not-your-subscription`.

**Initial copy, one page** — on the publisher,
`GET /v1/subscriptions/{id}/dump?type=user.changed.v1&limit=100&cursor=<cursor>`. `type` is
required and must be one of the subscription's; `limit` goes from 1 to 500, 100 when left out;
`cursor` is left out for the first page and is then the `nextCursor` of the page before.
Answers 200:

```json
{
  "items": [
    {
      "subject": "4f0b8a52-3c1e-4c7a-9d55-0e6f2b9f1a10",
      "subjectversion": 3,
      "data": { "id": "4f0b8a52-3c1e-4c7a-9d55-0e6f2b9f1a10", "email": "ada@example.com" }
    }
  ],
  "nextCursor": "4f0b8a52-3c1e-4c7a-9d55-0e6f2b9f1a10"
}
```

`nextCursor` is `null` on the last page. Refused with 400 `invalid-request` (no type, a limit
out of range), 400 `type-not-in-subscription`, 404 `subscription-not-found`, 403
`not-your-subscription`, 403 `not-authorized` (the allow list no longer gives it every type it
has) and 409 `not-in-initial-copy` (it is already active or stopped). 503 `dump-read-failure`
when the publisher's `dump` fails, and 500 `invalid-dump-item` when an item it read has an
empty subject, a version that is not a positive integer, or data that does not
satisfy the type's schema. Its message names the type, the aggregate's id and version, and the
paths of the fields that fail — `user.changed.v1: subject 4f0b…, version 4, does not satisfy its
schema at email` — never the data nor what the validator said, which may quote the value it
refused. The publisher reports that item at once (`invalid-dump-item`): the
defect is in its own data or its own `dump`, and the subscriber's initial copy cannot go past it.

**Activate** — on the publisher, `POST /v1/subscriptions/{id}/activate`, no body, once the
initial copy is taken. Answers 200 `{ "state": "active" }`, also when it was already active.
Refused with 404 `subscription-not-found`, 403 `not-your-subscription`, 403 `not-authorized`
and 409 `subscription-stopped`.

**Deliver** — on the subscriber, `POST /v1/deliveries`, to the `deliveryUrl` it subscribed
with:

```json
{
  "subscription": "<subscription id>",
  "events": [
    {
      "specversion": "1.0",
      "id": "b3a7c0de-5d1f-4e2a-8c3b-9f6e1d2a4b5c",
      "source": "identity-web-service",
      "type": "user.changed.v1",
      "subject": "4f0b8a52-3c1e-4c7a-9d55-0e6f2b9f1a10",
      "time": "2026-12-09T10:15:30.123Z",
      "datacontenttype": "application/json",
      "data": { "id": "4f0b8a52-3c1e-4c7a-9d55-0e6f2b9f1a10", "email": "ada@example.com" },
      "position": 42,
      "subjectversion": 4,
      "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    }
  ]
}
```

`subscription` is the id the publisher gave it; `events` holds at most 100, in increasing
order of `position`, each from the caller (`source`), with an `id` that is a UUIDv4 and a
`time` in UTC, ISO 8601 with milliseconds. Answers 200 `{ "acceptedUpTo": 42 }`: the
subscriber has stored everything up to that position, and a batch it already had is accepted
again without storing anything. Refused, for the whole batch, with 400 `invalid-batch` (not
that shape, over 100 events, out of order, an envelope that is not valid, an event from
another source), 404 `subscription-not-found`, 403 `not-your-subscription`, 400
`type-not-in-subscription` and 422 `event-does-not-satisfy-schema`, whose message names the
event's position, its type and the paths of the fields that fail — `event 42: user.changed.v1
does not satisfy its schema at email` — never what the validator said.

### The command line

Expose it in the application's environment — the shell of its hosting platform — with the same
configuration:

```ts
// scripts/event-exchange.ts
import { exchange } from '../src/event-exchange/exchange.js';

const { exitCode, output } = await exchange.commandLine(process.argv.slice(2));
console.log(output);
process.exit(exitCode);
```

```
event-exchange status                      every queue: state, pending, the oldest, the last error
event-exchange resume <subscription-id>    resume a stopped queue; it is retried at once
event-exchange unsubscribe <subscription-id>
event-exchange test-alert                  open a test alert; the running application closes it (see «Alerts»)
```

It exits with 0 when the command did what it says; 1 when it was refused, or the database or
the publisher did not answer; and 2, with the usage, for a command it does not know or one
without its subscription id. Unsubscribing from the
subscriber also unsubscribes at the publisher, and discards what its inbox had not processed,
reporting it (see «What is reported»). A subscription declared in code is requested
again at the next start, so unsubscribing and restarting rebuilds the copy.

### What is reported

The library reports to your `FailureReporter` what needs a person: a queue that stopped (in the
application where it stopped), a subscriber taken off the allow list (delivery to it stops until
it is back on the list and someone resumes it), a queue failing for an hour, a subscription in
initial copy for 24 hours, an item of the publisher's own dump that is not valid (each time a
subscriber asks for the page that holds it, naming the aggregate and never its data), a
subscription refused at start, credentials refused, a runner whose database has been down for an
hour, and a request `nodeListener` could not answer because of a defect — the handler throwing or
rejecting, or a `Request` it could not build — (`request-failed`, a 500, with the method, the path
and the class of what was thrown, never the body). A retry that recovers is never reported, nor a
request refused for the caller's own mistake.

**No report carries the text of an error the library did not make**, and neither does a last
error, `status` or the command line: what your database or your handler throws can quote a
value — Postgres writes `invalid input syntax for type uuid: "ana@example.com"`, and
`Key (email)=(…)` into a uniqueness violation's detail. They name what failed instead: the
operation, the class of the error and its code, as in
`the store failed to run a transaction: DatabaseError, code 23505` or
`the handler of user.changed.v1 failed unexpectedly: DatabaseError, code 22P02`. The text a
report still carries is written for it: the `reason` your handler declares (below), and the
`message` of `credentials-rejected` and `subscription-refused`, about your own credentials and
subscription. The error itself, when the library has it
at hand, comes to your reporter apart, as the second argument of `report(failure, origin)`:
`origin.error` is what the store or your handler threw, as it was, message and detail included,
for your own diagnosis. **What goes to error tracking of it goes through `redactError`**: the
class, the code and the stack frames of the error and of every `cause` and every error an
`AggregateError` gathers (the first 20, `MAX_GATHERED_ERRORS`) — never a message: the lines a
stack starts with, `Name: message` and every line the message adds, are dropped by count, and of
each frame only a function name and a file location that read as such are kept, anything else
written `<redacted>`. That is the rule for every application that uses the library,
identity-web-service and alexandria-web-application included:

```ts
// src/event-exchange/reporter.ts
import {
  redactError,
  type FailureOrigin,
  type FailureReporter,
  type ReportedFailure,
} from '@code-sherpas/event-exchange';
import { errorTracking } from '../error-tracking.js';

/** The failure as it is, and of the error it came from only what `redactError` keeps. */
function reportToErrorTracking(failure: ReportedFailure, origin?: FailureOrigin): void {
  errorTracking.capture(
    origin === undefined ? failure : { ...failure, origin: redactError(origin.error) },
  );
}

export const errorTrackingReporter: FailureReporter = { report: reportToErrorTracking };
```

The `StoreFailure` the library returns to your own calls keeps the error in `cause`, as always. A
`transient` or `permanent` failure your handler returns is kept and reported with the `reason`
you write, so write it without values: `describeError(cause)` gives the class and code the
library uses.

It also reports, as `unprocessed-events-discarded`, the events a subscription had received and
not processed when it is unsubscribed, or replaced at start by another subscription for the same
publisher — the publisher had lost its side, for instance. They are discarded with it: the
report says how many (`count`) and which — each one's publisher, type, id, subject and position,
never its data; the first `MAX_DISCARDED_EVENTS_REPORTED` (1,000) in order of position, with
`truncated: true` when there were more — and is the only trace of them. A copy repairs itself
from its new initial copy; for a reaction, an effect that must still happen is yours to repair,
from the events it names: their data is gone from the subscriber, and the publisher's log keeps
it only until the event is older than the publisher's retention (`retentionMs`, 30 days by
default) and every subscription of its type has accepted it. An empty inbox reports nothing. It
opens no alert: there is no condition that could clear, so an alert could never resolve itself.

Your reporter cannot stop the library: if it throws, or is `async` and rejects, deliveries and
processing go on as if it had reported, and the failure it could not report is written to
standard error with the class of what it threw — not its text, which can quote what it was
handed.

An application taken off the list for good must also be unsubscribed (`unsubscribe <id>`):
until then, the log keeps every event its subscription has not accepted.

### Alerts

Reporting tells error tracking; an alert tells a person, and closes itself once nothing needs
them. Each application gives the library an `AvailabilitySignal`, and once a minute the runner
of the instance that holds the lease — one per application — signals the whole availability:
`available`, or `unavailable` with every situation that holds. Five situations open an alert,
and each clears when its condition does:

| Situation              | Where                                      | Opens                                                                   | Clears                   |
| ---------------------- | ------------------------------------------ | ----------------------------------------------------------------------- | ------------------------ |
| `queue-stopped`        | where the queue stopped                    | a delivery or a processing queue stops                                  | it is resumed, and moves |
| `failing-for-an-hour`  | where it is retried                        | a delivery, a processing or subscribing at start has failed for an hour | it recovers              |
| `credentials-rejected` | the application whose credentials they are | another application, or the provider, refuses them                      | a call there succeeds    |
| `subscription-refused` | the subscriber                             | the publisher refuses a declared subscription                           | it is accepted           |
| `initial-copy-stuck`   | the publisher                              | a subscription has been in initial copy for 24 hours                    | it activates             |

Retries, failures shorter than an hour and the calls an application refuses open nothing.

`createHeartbeatSignal({ url })`, from `@code-sherpas/event-exchange-heartbeat`, signals to a
heartbeat: `GET <url>` while the application is available, `POST <url>/fail` with every
situation in words while it is not. A heartbeat opens an incident on the first failure and keeps
it open; it also opens one when nothing arrives within its period and grace, which is how an
application, or its runner, that is down alerts. Better Stack's heartbeats, on its free plan,
take `<url>` and `<url>/fail` this way. **That the next `GET` resolves an incident opened with
`/fail` is what their documentation implies, and is not yet confirmed against a real
heartbeat** — `event-exchange test-alert` against one is how to confirm it (step 3). With
Better Stack:

1. **Heartbeats → Create heartbeat**, one per application, named
   `<application> · event-exchange`: expected **every minute**, with a **grace period** longer
   than a deploy — 20 minutes, for instance — and on-call settings that reach the channel your
   alerts go to.
2. Copy its URL into the application's environment as a secret, for instance
   `EVENT_EXCHANGE_HEARTBEAT_URL`. Whoever has it can open and resolve its incidents, so the
   library never writes it in a failure, a report or a log.
3. Run `event-exchange test-alert` in the application's shell: it signals a test situation,
   which opens an incident, and the running application's next signal, within a minute,
   resolves it — or keeps it open if something is really wrong. The command signals nothing
   else: it runs in a process of its own, which does not know what the running instance knows,
   so it never closes an alert from there.

The signal is given at the start of a runner's pass, so it says what the passes before it left,
and again each time a long pass checks the lease — before each batch, page or event — so a large
initial copy does not silence it; it is given only by the instance that holds the lease. A single
handler that takes longer than the heartbeat's grace does silence it, and alerts as down. An application that publishes
and subscribes holds both leases in one instance, so the signal sees both roles. What only the
instance that runs knows — a subscription refused at start, credentials refused — is seen again
by the instance that takes over after a deploy at its first attempt. A database that does not
answer stops the runner, and with it the signal: past the heartbeat's grace, that alerts as a
heartbeat missed.

A signal that is refused — a wrong URL, a heartbeat deleted — is reported at once as
`availability-signal-failing`, and one that is not answered is reported once it has lasted an
hour; either way, once per streak, and the runner goes on. Leave `availability` out in tests and
local development: nothing is signalled.

## Testing an application

`@code-sherpas/event-exchange/testing` has in-memory stores, a manual clock, a recording
reporter, test credentials that need no identity provider, and an in-memory network.

## Developing

```sh
pnpm install
pnpm test:unit        # the core, cell by cell, with the in-memory implementations; OAuth against a local issuer; this README's examples compile
pnpm test:postgres    # the storage against a Postgres of its own, with concurrency (needs Docker)
pnpm test:e2e         # applications with their own databases and servers, over HTTP (needs Docker)
pnpm lint && pnpm format:check && pnpm typecheck
```

`scripts/with-test-postgres.sh` starts a Postgres for the run and removes it when it ends.

## Releasing

Changes reach `main` through the merge queue. A change to a package carries a changeset
(`pnpm changeset`); merging it opens a «Version packages» pull request, and merging that one
publishes to npm from GitHub Actions with Trusted Publishing — no token. See
[docs/release-setup.md](docs/release-setup.md).

## License

MIT
