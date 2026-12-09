# event-exchange

Events between the applications of an organization, without a message broker. The
application that owns some data **records** an event in its own database, in the same
transaction as the change; the library **delivers** it, in order, to every application that
subscribed; the subscriber **stores** it and **processes** it apart, so its copy of the data
converges on the latest state whatever is repeated, late or down.

It implements the standard
[Application Collaboration](https://github.com/code-sherpas/software-development-standards/blob/main/application-collaboration.md).
This repository holds its technical documentation: how to install it, configure it and run it.

| Package                                                                     | What it is                                                                                                                                     |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@code-sherpas/event-exchange`](packages/event-exchange)                   | The core: recording, delivering, receiving, processing, the initial copy, retries, the HTTP routes and the command line. It knows no provider. |
| [`@code-sherpas/event-exchange-postgres`](packages/event-exchange-postgres) | Storage in PostgreSQL, in a schema of its own, with SQL only: the application runs it through its own client.                                  |
| [`@code-sherpas/event-exchange-oauth2`](packages/event-exchange-oauth2)     | Authentication between applications with OAuth 2.0 client credentials, with a preset for Auth0.                                                |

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
  a copy is unsubscribing and subscribing again.
- **The version rule**: a handler stores what arrives only when its `subjectVersion` is greater
  than the one it holds. That is what makes the initial copy, repeats and late arrivals all end
  on the latest state.
- **Failures** are transient — retried without end, waiting 1 s doubling up to an hour — or
  permanent — retried five times in about thirty minutes, then that queue **stops** until
  someone resumes it. No event is ever skipped.
- **One runner** per application at a time, chosen by a lease in the database, looks for work
  about every second and wakes up at once when its own instance records or receives. A long
  pass renews the lease between batches and pages, and stops as soon as it has lost it.
- **Retention**: the publisher keeps an event accepted by every subscriber of its type for seven
  days; the subscriber deletes what it processed.

## Installing

```sh
pnpm add @code-sherpas/event-exchange @code-sherpas/event-exchange-postgres @code-sherpas/event-exchange-oauth2 neverthrow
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

### Its database

The storage only speaks SQL through what you hand it. With Prisma:

```ts
import type { PostgresDatabase } from '@code-sherpas/event-exchange-postgres';
import { Prisma } from '@prisma/client';

type Transaction = Prisma.TransactionClient;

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
import { createEventExchange } from '@code-sherpas/event-exchange';
import {
  createPostgresAccessTokenCache,
  createPostgresLeaseStore,
  createPostgresPublisherStore,
} from '@code-sherpas/event-exchange-postgres';
import {
  createClientCredentialsProvider,
  createJwtCallerIdentifier,
} from '@code-sherpas/event-exchange-oauth2';
import { userChangedV1, userDeletedV1 } from '@code-sherpas/identity-web-service-events';

const exchange = createEventExchange<Transaction>({
  application: 'identity-web-service',
  basePath: '/event-exchange',
  callerIdentifier: createJwtCallerIdentifier({
    issuer: process.env.AUTH0_ISSUER,
    audience: process.env.EVENT_EXCHANGE_AUDIENCE, // this application's API identifier
    applications: { [process.env.ALEXANDRIA_CLIENT_ID]: 'alexandria-web-application' },
  }),
  credentials: createClientCredentialsProvider({
    issuer: process.env.AUTH0_ISSUER,
    clientId: process.env.EVENT_EXCHANGE_CLIENT_ID,
    clientSecret: process.env.EVENT_EXCHANGE_CLIENT_SECRET,
    audiences: { 'alexandria-web-application': process.env.ALEXANDRIA_EVENT_EXCHANGE_AUDIENCE },
    cache: createPostgresAccessTokenCache(eventExchangeDatabase.pool),
    encryptionKey: process.env.EVENT_EXCHANGE_TOKEN_KEY, // openssl rand -base64 32
  })._unsafeUnwrap(),
  reporter: { report: (failure) => errorTracking.capture(failure) },
  leases: createPostgresLeaseStore(eventExchangeDatabase.pool),
  publisher: {
    eventTypes: [
      { type: 'user.changed.v1', schema: userChangedV1, dump: readUsersPage },
      { type: 'user.deleted.v1', schema: userDeletedV1 },
    ],
    // Who may receive what. Anything else is refused.
    allowList: { 'alexandria-web-application': ['user.changed.v1', 'user.deleted.v1'] },
    store: createPostgresPublisherStore(eventExchangeDatabase, {
      application: 'identity-web-service',
    }),
  },
});
```

Each business operation records its events last, in its own transaction:

```ts
exchange.publisher.record(transaction, [
  {
    type: 'user.changed.v1',
    subject: user.id,
    subjectVersion: user.version,
    data: { id: user.id, email: user.email },
  },
]);
```

Declare an interface for it in your business logic and implement it with `record`, rather than
calling the library from the domain. `dump` reads the current state of every aggregate of a
type, a page at a time, ordered by a cursor of your choice.

### Subscribing

```ts
import { handle } from '@code-sherpas/event-exchange';
import { userChangedV1 } from '@code-sherpas/identity-web-service-events';

createEventExchange<Transaction>({
  application: 'alexandria-web-application',
  basePath: '/event-exchange',
  /* callerIdentifier, credentials, reporter, leases: as above */
  subscriber: {
    baseUrl: process.env.EVENT_EXCHANGE_BASE_URL, // https://alexandria.example/event-exchange
    publishers: { 'identity-web-service': process.env.IDENTITY_EVENT_EXCHANGE_URL },
    subscriptions: [
      {
        publisher: 'identity-web-service',
        eventTypes: [
          handle('user.changed.v1', userChangedV1, (state, transaction) =>
            keepPerson(state, transaction),
          ),
        ],
      },
    ],
    store: createPostgresSubscriberStore(eventExchangeDatabase),
  },
});
```

A handler is a thin adapter: it translates the state into one entry point of your business
logic, runs in the same transaction that deletes the event from the inbox, applies the version
rule, gives the same result for a repeat, and returns `transient` for a failure that fixes
itself — something from another publisher not there yet — or `permanent` for one that does
not. A handler that throws is permanent.

### Routes and start

Subscribers receive over HTTPS: a publisher refuses a delivery address over plain HTTP unless
`allowHttpDeliveryUrls` is set, which is only for tests and local development.

Every route hangs from `basePath`: `POST /v1/subscriptions`, `DELETE /v1/subscriptions/{id}`,
`GET /v1/subscriptions/{id}/dump`, `POST /v1/subscriptions/{id}/activate` on a publisher, and
`POST /v1/deliveries` on a subscriber. Every call is authenticated as an application.

```ts
// Next.js: app/event-exchange/[...path]/route.ts
export const GET = exchange.handleRequest;
export const POST = exchange.handleRequest;
export const DELETE = exchange.handleRequest;

// Express
app.use('/event-exchange', exchange.nodeListener);

// At start, and on shutdown
(await exchange.start()).match(
  () => undefined,
  (failure) => {
    throw new Error(`event-exchange did not start: ${JSON.stringify(failure)}`);
  },
);
process.on('SIGTERM', () => exchange.stop());
```

`start` refuses while a type no longer published still has subscribers, naming them.

### The command line

Expose it in the application's environment — the shell of its hosting platform — with the same
configuration:

```ts
// scripts/event-exchange.ts
const { exitCode, output } = await exchange.commandLine(process.argv.slice(2));
console.log(output);
process.exit(exitCode);
```

```
event-exchange status                      every queue: state, pending, the oldest, the last error
event-exchange resume <subscription-id>    resume a stopped queue; it is retried at once
event-exchange unsubscribe <subscription-id>
```

Unsubscribing from the subscriber also unsubscribes at the publisher. A subscription declared
in code is requested again at the next start, so unsubscribing and restarting rebuilds the copy.

### What is reported

The library reports to your `FailureReporter` what needs a person: a queue that stopped (in the
application where it stopped), a subscriber taken off the allow list (delivery to it stops until
it is back on the list and someone resumes it), a queue failing for an hour, a subscription in
initial copy for 24 hours, a subscription refused at start, credentials refused, and a runner
whose database has been down for an hour. A retry that recovers is never reported.

An application taken off the list for good must also be unsubscribed (`unsubscribe <id>`):
until then, the log keeps every event its subscription has not accepted.

## Testing an application

`@code-sherpas/event-exchange/testing` has in-memory stores, a manual clock, a recording
reporter, test credentials that need no identity provider, and an in-memory network.

## Developing

```sh
pnpm install
pnpm test:unit        # the core, cell by cell, with the in-memory implementations; OAuth against a local issuer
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
