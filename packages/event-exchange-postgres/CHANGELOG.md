# @code-sherpas/event-exchange-postgres

## 0.4.1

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
- 580c0df: A subscription that is unsubscribed, or replaced at start by another subscription for the same publisher, no longer loses what its inbox had not processed in silence: the subscriber reports it to its `FailureReporter` as the new `ReportedFailure` kind `unprocessed-events-discarded`, once they are discarded — the subscription, its publisher, the cause (`replaced`, with the new subscription's id, or `unsubscribed`), how many events (`count`) and which: each one's publisher, type, id, subject and position, never its data. It names at most the first `MAX_DISCARDED_EVENTS_REPORTED` (1,000, exported) in order of position, with `truncated: true` when there were more. An empty inbox reports nothing.

  A reporter that switches over `ReportedFailure['kind']` exhaustively has to decide the new kind. A `SubscriberStore` of your own has to return what it discarded: `replaceSubscription(subscription, namedAtMost)` now answers `inserted`, or `replaced` with the replaced id and a `DiscardedInbox` — how many events it deleted and the first `namedAtMost` in order of position — and `deleteSubscription(id, namedAtMost)` answers `deleted` with a `DiscardedInbox`, or `not-found`, reading and deleting the inbox in one transaction. The Postgres and in-memory stores do.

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

### Patch Changes

- Updated dependencies [fd4097c]
  - @code-sherpas/event-exchange@0.1.0
