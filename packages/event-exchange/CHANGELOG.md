# @code-sherpas/event-exchange

## 0.4.1

### Patch Changes

- f656697: The command line's help for `test-alert` says what it does: it opens a test alert, and the running application closes it at its next signal. It used to say the command closed it itself.

## 0.4.0

### Minor Changes

- 4e1a01c: Alerts that resolve themselves (ALEXANDRIA-708). The runner that holds the lease signals the
  application's availability once a minute to an `AvailabilitySignal` given as `availability`:
  `available`, or `unavailable` with every situation that needs a person — a queue stopped, a
  queue failing for an hour, credentials refused, a subscription refused at start, an initial copy
  stuck for 24 hours. The new package `@code-sherpas/event-exchange-heartbeat` signals to a
  heartbeat (`GET <url>`, `POST <url>/fail`), such as Better Stack's. The command line gains
  `test-alert`, and a refused or silent signal is reported as `availability-signal-failing`. An
  application that publishes and subscribes now runs both runners in the instance that holds both
  leases.

## 0.3.1

### Patch Changes

- 4ad389a: A delivery larger than the subscriber's `maxRequestBodyBytes` reaches the publisher as the 413 it is, every time, and no longer as a broken connection every other time (ALEXANDRIA-921). When a route answers before reading the whole body, `nodeListener` now lets the rest arrive and drops it, keeping none of it, and only then answers, with `Connection: close`: before, it closed the connection on a body still arriving, so the publisher counted half its attempts as transient and its queue took hours to stop instead of about thirty minutes, with «fetch failed» as its reason. It lets at most four times `maxRequestBodyBytes` arrive in all, never less than 64 MiB, and waits for the rest at most 15 seconds; a larger or slower body is answered at once and its connection closed behind it, and its sender may still see it broken. Requests whose body was read whole keep their connection as before. The connections of refused requests no longer stay open.

## 0.3.0

### Minor Changes

- f234b8f: The publisher keeps an event every subscription has accepted for 30 days by default, instead of
  7, and `createEventExchange` takes `publisher.retentionMs` to choose another period
  (`DEFAULT_RETENTION_MS` is exported). It is how long the content of an event a subscriber
  discarded can still be recovered from the publisher's log, and how long the personal data events
  carry lives there. The daily job can keep an event up to a day past it, and raising it keeps personal data longer.
  A value that is not a positive whole number of milliseconds up to `MAX_RETENTION_MS` (719,162 days,
  a technical bound so the cutoff is always a valid date; exported) — also in
  `createPublisher`, which took `retentionMs` without checking it — fails with
  `invalid-configuration`. An application that relied on events going after 7 days now keeps them
  30 unless it sets `retentionMs`.
- 58f1b71: What the storage, an application's handler or anything else of the application throws no longer
  reaches a last error, `status`, the command line, a report or an HTTP answer as text, because it
  can quote a value: Postgres writes `invalid input syntax for type uuid: "ana@example.com"`, and
  an application's trigger raises what it likes. What failed is named instead — the operation, the
  class of the error and its code, such as Postgres's SQLSTATE:

  - the last error of a store failure, and `processing-failing-for-an-hour` and
    `runner-failing-for-an-hour`, read `the store failed to run a transaction: DatabaseError, code 23505`;
  - the last error of a handler that throws or rejects, and `processing-stopped` and
    `subscribing-failing-for-an-hour`, read
    `the handler of user.changed.v1 failed unexpectedly: DatabaseError, code 22P02`;
  - the command line says `the database failed to list subscriptions: DatabaseError, code 23505`;
  - `request-failed` carries `error: { className, code }` in place of `cause`.

  The error itself stays with the application. `FailureReporter.report` takes a second, optional
  argument, `origin: { error }`: what the store or the handler threw, as it was, handed apart from
  the failure with `processing-stopped`, `subscribing-failing-for-an-hour`,
  `runner-failing-for-an-hour` and `request-failed` (not when the `Request` could not be built,
  because what `Headers` throws quotes a header). A reporter that takes one argument keeps working
  and receives none of it. The origin never goes to standard error, and a reporter that throws or
  rejects is written there by the class of what it threw, not its text, which could quote the
  origin; `toNodeListener` without a reporter no longer prints what the handler threw. A code is
  kept only when it is a string that reads as one; an error that throws when read is
  `unreadable`. The `StoreFailure` returned to the application's own
  calls keeps `cause`, as before. `describeError`, `summarizeError` and `ErrorSummary` are
  exported, for a handler that writes the `reason` of a failure it declares: that `reason` is kept
  and reported as the handler wrote it. `RecordingReporter` keeps the origins in `origins`, and
  `Outage.start` takes the error the database throws.

  `redactError` (exported, with `RedactedError`) is what an application's reporter sends to error
  tracking of the `origin`: the class, the code and the stack frames of the error and of every
  `cause` and the first `MAX_GATHERED_ERRORS` (20) errors an `AggregateError` gathers, never a
  message nor the lines a stack starts with — and of each frame only a function name and a file
  location that read as such — as plain data, and it never throws. The README's reporter uses it; it is the rule for every application.

  A `lastError` stored before the upgrade keeps its text until its queue moves again or is resumed;
  a queue retrying at the upgrade can report it once more after its hour.

- 580c0df: A subscription that is unsubscribed, or replaced at start by another subscription for the same publisher, no longer loses what its inbox had not processed in silence: the subscriber reports it to its `FailureReporter` as the new `ReportedFailure` kind `unprocessed-events-discarded`, once they are discarded — the subscription, its publisher, the cause (`replaced`, with the new subscription's id, or `unsubscribed`), how many events (`count`) and which: each one's publisher, type, id, subject and position, never its data. It names at most the first `MAX_DISCARDED_EVENTS_REPORTED` (1,000, exported) in order of position, with `truncated: true` when there were more. An empty inbox reports nothing.

  A reporter that switches over `ReportedFailure['kind']` exhaustively has to decide the new kind. A `SubscriberStore` of your own has to return what it discarded: `replaceSubscription(subscription, namedAtMost)` now answers `inserted`, or `replaced` with the replaced id and a `DiscardedInbox` — how many events it deleted and the first `namedAtMost` in order of position — and `deleteSubscription(id, namedAtMost)` answers `deleted` with a `DiscardedInbox`, or `not-found`, reading and deleting the inbox in one transaction. The Postgres and in-memory stores do.

- eeeb928: The publisher reports an item of its own dump that is not valid as soon as a subscriber asks for
  the page that holds it, with a new `ReportedFailure`, `invalid-dump-item`: the subscription, the
  subscriber, the type with its version and the aggregate's id (and its version, when it has a
  positive one), never its data. Until now it learnt of it only 24 hours later, through
  `initial-copy-stuck`. It is reported each time the page is asked for, and the subscriber is
  refused as before. A `FailureReporter` that branches on every kind has one more to decide, and
  the `invalid-dump-item` variant of `DumpFailure` now carries that `item` too.
- a137f9d: `nodeListener` reports the 500 it answers when a request cannot be answered because of a defect, and no longer sends what was thrown to the caller. A 500 the handler itself answers, such as `invalid-dump-item`, is unchanged.

  - `ReportedFailure` has a new variant, `request-failed`: the request reached `nodeListener` and
    could not be answered because of a defect — the `Request` could not be built from what Node
    accepted (`request-not-built`), or the handler threw, rejected or its answer could not be
    written (`handler-failed`). It carries the method, the path without its query, whether the
    headers had already gone, and the `cause` as it was thrown — for `request-not-built`, an `Error` that withholds the original message, which can quote a header; never the body nor the headers.
    A `switch` over `ReportedFailure['kind']` with no `default` has to decide it.
  - The body of that 500 is always `{"error":{"code":"internal-error","message":"the request could not be answered"}}`;
    it used to carry the `Error`'s message.
  - `createEventExchange` hands its `reporter` to `nodeListener`; nothing else to configure.
    `toNodeListener(handler, reporter?)` takes it as an optional second argument: without one,
    the failure is written to standard error. A reporter that throws or rejects does not bring
    the process down: what it failed on goes to standard error too.
  - A request refused for the caller's own mistake (400 `malformed-request`, 405) is still not
    reported.

- a131c34: The routes no longer read a request's body without limit. `maxRequestBodyBytes`, a new option
  of `createEventExchange`, sets the largest body they read: 16
  MiB when left out, exported as `DEFAULT_MAX_REQUEST_BODY_BYTES`. A larger body is refused with
  413 (`body-too-large`) and its reason — before reading any of it when `Content-Length` already
  passes the limit, and otherwise as soon as what has arrived passes it, without reading the rest.
  16 MiB leaves some 160 KiB per aggregate in a full delivery of 100 events; a subscriber of a
  publisher whose aggregates are larger must raise it, because a 413 is permanent for the
  publisher and stops its queue to that subscriber, with the reason in `status`, until it is
  resumed. A value that is not a positive whole number fails with `invalid-configuration`. A body whose
  stream fails before its end — the caller went away — is now 400 `unreadable-body` rather than
  `invalid-json`.
- ebc0b0d: What a schema's validator says no longer leaves the application that validated, because a
  validator may write the value it refused into its message — an email, a name — and the other
  application keeps that message as its last error and reports it. Where the value fails goes
  instead: the type, the aggregate and the paths of the fields that fail.

  - The 500 `invalid-dump-item` a publisher answers reads
    `user.changed.v1: subject 4f0b…, version 4, does not satisfy its schema at email`
    (or `…: an item has no subject`, `…: subject 4f0b… has no positive version`). The subscriber
    keeps it as its `lastError` and reports it with `subscribing-failing-for-an-hour`, as before,
    now without the value.
  - The 422 `event-does-not-satisfy-schema` a subscriber answers reads
    `event 42: user.changed.v1 does not satisfy its schema at email`. The publisher keeps it as its
    `lastError`, which `status` and `delivery-stopped` show.
  - The subscriber's own `lastError`, and `subscribing-failing-for-an-hour` and
    `processing-stopped`, say `user.changed.v1 does not satisfy its schema at email` when its own
    validator refuses an item of a page or an event of its inbox.
  - `SchemaViolation` has a new field, `where`: the paths that fail (`{ kind: 'paths', paths }`)
    or that the validator threw (`{ kind: 'validator-threw' }`), exported as
    `SchemaViolationWhere`. Its `issues` keep the validator's messages for the application that
    validated, such as the one `record` returns.
  - The `does-not-satisfy-schema` item of the `invalid-dump-item` the publisher reports, and of
    `DumpFailure`, carries `where` too. `DumpFailure`'s `invalid-dump-item` no longer has a
    `problem`, and `ReceiveRefusal`'s `event-does-not-satisfy-schema` has `type` and `where` in
    place of `issues`.

  A path names fields and positions only (`address.zip`, `items.2`); a segment that is not a
  field's name — a key of a record keyed by email — is written `*`, because it can be the value
  refused.

  The routes, the status codes and the error codes are the same; only the messages change. Both
  sides stop sending the messages once both run this version, and a `lastError` stored before the
  upgrade keeps its text until its queue moves again or is resumed.

### Patch Changes

- 8b7630f: A `FailureReporter` that throws, or is `async` and rejects, no longer stops the publisher's or the subscriber's runner, nor cuts a delivery, a processing or a subscription short: what was reporting goes on as if it had reported, and the failure it could not report is written to standard error with what the reporter threw or rejected with. Before, a reporter that threw left a pass unfinished — the state it was saving was lost and the runner stopped scheduling passes — and one that rejected left an unhandled rejection, which ends a Node process.

## 0.2.0

### Minor Changes

- 835639e: A subscription that only reacts can be declared with `initialCopy: false`: it activates without reading the publisher's current state and receives what is recorded from the moment it was registered. Left out, `initialCopy` is `true` and nothing changes. The protocol and the publisher are the same.

### Patch Changes

- ee8a3d6: `nodeListener` no longer brings the process down when a request cannot be read as one. A
  `Host` that is not a host, or a target that is not a URL, is refused with 400
  (`malformed-request`) and its reason; a method a `Request` cannot carry, such as `TRACE`, with
  405; a handler that throws instead of answering, with 500. Before, any of them threw outside the
  listener's promise and, behind `http.createServer`, ended the process — without credentials.

## 0.1.1

### Patch Changes

- f94771d: The three packages share one version, always. `@code-sherpas/event-exchange-postgres` and `@code-sherpas/event-exchange-oauth2` accept any 0.x of the core as a peer, instead of only the version they were released with: the 1.0.0 published by mistake is withdrawn.

## 0.1.0

### Minor Changes

- fd4097c: First release: record events in the same transaction as the change, deliver them in order to every subscriber, take an initial copy and keep it converged with the version rule, without a broker. Storage in PostgreSQL and authentication with OAuth 2.0 client credentials, with a preset for Auth0.
