# State model

The transition tables and the outcomes of every operation of the library, as
[Exhaustive State Coverage](https://github.com/code-sherpas/software-development-standards/blob/main/exhaustive-state-coverage.md)
asks. The types that implement them are in `packages/event-exchange/src/subscriptions.ts`;
each cell has its test, named after it, in `publisher-subscription.test.ts`,
`subscriber-subscribing.test.ts`, `subscriber-discarding.test.ts` and
`subscriber-inbox.test.ts`, and each outcome in `outcomes.test.ts`.

**Alerts.** Where a cell says _reported_, the library reports to the application's error
tracking through its `FailureReporter`. The cells that also need a person — a queue stopped, a
queue failing for an hour, credentials refused, a subscription refused at start, an initial copy
stuck for 24 hours — alert as well, through the application's `AvailabilitySignal`, and the alert
clears when the cell's condition does: see «Availability», below.

**A reporter that fails stops nothing.** Every cell that reports hands the failure to the
`FailureReporter` the same way, through `report` in `packages/event-exchange/src/reporting.ts`
(lint refuses reading `report` anywhere else). If the reporter throws, or returns a promise that rejects, the
cell does everything else it says — the state is saved, the pass finishes, the runner keeps
running — and the failure that could not be reported goes to standard error together with what
the reporter threw or rejected with. Nothing waits for the reporter. The cells are in
`reporter-failure.test.ts`, one per place that reports, with a reporter that throws and one that
rejects.

## A subscription, in its publisher

States: **initial copy** (registered; events after the registration wait), **active**
(delivered in order; healthy, or retrying after failures) and **stopped** (a permanent failure
outlived its retries; nothing is delivered until someone resumes it).

| State ↓ / what happens → | Subscribe, same types                            | Subscribe, other types   | Ask for the initial copy     | Activate           | An event is recorded | A delivery is accepted          | A transient failure             | A permanent failure, after 5 retries | 1 h failing                      | 24 h           | Resume                  | Unsubscribe                       |
| ------------------------ | ------------------------------------------------ | ------------------------ | ---------------------------- | ------------------ | -------------------- | ------------------------------- | ------------------------------- | ------------------------------------ | -------------------------------- | -------------- | ----------------------- | --------------------------------- |
| None                     | Initial copy, registered at the current position | Initial copy             | Refused: not found           | Refused: not found | —                    | —                               | —                               | —                                    | —                                | —              | Refused: not found      | No effect: not found              |
| Initial copy             | No change                                        | Refused: different types | A page of the current state  | Active             | Waits, not delivered | —                               | —                               | —                                    | —                                | Reported, once | Refused: not stopped    | Deleted, with what it had pending |
| Active                   | No change                                        | Refused: different types | Refused: not in initial copy | No change          | Delivered in order   | Accepted mark moves; next batch | Retried, 1 s doubling up to 1 h | Stopped; reported                    | Reported, once; goes on retrying | —              | Refused: not stopped    | Deleted, with what it had pending |
| Stopped                  | No change                                        | Refused: different types | Refused: not in initial copy | Refused: stopped   | Waits, not delivered | —                               | —                               | —                                    | —                                | —              | Active, retried at once | Deleted, with what it had pending |

Also refused, with the reason: subscribing for an application not on the publisher's list, or
to a type the list does not give it (_not authorized_); to a type it does not publish
(_unknown type_); and any route of a subscription by an application other than its subscriber
(_not your subscription_). A subscriber whose address changed keeps its subscription; only the
address is updated.

**Pending is a mark, not a row per event.** Delivery is strictly in order and a batch goes out
only once the previous one is accepted, so «what each subscriber has accepted» is one position
per subscription, `acceptedUpTo`. The events after it, of the subscription's types, are what is
pending for it.

**Invariants.** Nothing at or before `acceptedUpTo` is ever delivered again by the publisher on
its own; nothing after it is ever skipped; `acceptedUpTo` never moves past an event that was not
sent; one subscription per subscriber.

### When an item of the dump is not valid

Decided by David on 2026-12-09: the publisher reports an item of its own dump that is not valid
— no subject, a version that is not a positive whole number, or data that does not satisfy the
schema of its type — as soon as a subscriber asks for the page that holds it, instead of learning
of it 24 hours later through `initial-copy-stuck`. The defect is the publisher's, its data or its
`dump`, and only it can fix it.

| State ↓      | Ask for a page with an item that is not valid                                                                                                                                                                                                                                                                                                        | Ask for it again, the item still not valid | Ask for it again, the item fixed     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------ |
| Initial copy | Refused (500 `invalid-dump-item`, naming the type, the aggregate's id and version, and the paths of the fields that fail); reported, once for the page however many items in it are not valid (`invalid-dump-item`: the subscription, the subscriber, the type with its version, the aggregate's id and version, and the paths that fail); no change | Refused; reported again                    | The page is served; nothing reported |
| Active       | Refused: not in initial copy; nothing read, nothing reported                                                                                                                                                                                                                                                                                         | The same                                   | The same                             |
| Stopped      | Refused: not in initial copy; nothing read, nothing reported                                                                                                                                                                                                                                                                                         | The same                                   | The same                             |

**What the report and the 500 carry.** The aggregate is named — its id, and its version when the
item has a positive one — and which rule it broke, and for data that does not satisfy its schema,
the paths of the fields that fail; never its data, nor the schema's messages, which some
validators write with the value they refused («What a validator says», below). An item with no
subject is reported as such. The 500's message reads, for each rule:
`user.changed.v1: an item has no subject`, `user.changed.v1: subject 4f0b… has no positive
version`, `user.changed.v1: subject 4f0b…, version 4, does not satisfy its schema at email`.

**A repeat is reported again**, because the publisher answers each request without keeping
anything about the ones before: remembering what it already reported would need state shared by
every instance and kept across restarts, and it would hide that the defect is still there. The
subscriber takes the 500 for a transient failure and asks again waiting 1 s doubling up to 1 h:
for each subscriber and type, about a dozen reports in the first hour and one an hour after
that, until the first request after the item is fixed. That volume is bounded and it says the
defect is still there; an error tracker that groups by kind and subject shows it as one issue.

**For the subscriber nothing else changes**: it is refused, retries without end and copies
nothing from that type until the page is served. Its `subscribingStates()` shows the
subscription `pending`, with the publisher's answer as `lastError` —
`people-web-service answered 500 invalid-dump-item: user.changed.v1: subject 4f0b…, version 4,
does not satisfy its schema at email`. After an hour of it, it reports
`subscribing-failing-for-an-hour`, as for any failure at start, with that same `lastError`: the
type, the aggregate and the fields, never the value. The 24-hour `initial-copy-stuck` still
follows in the publisher if nobody fixes it.

### What a validator says

Decided by David on 2026-12-09: a validator may write the value it refused into its messages —
an email, a name — so nothing the library sends to another application, keeps as a last error or
reports carries those messages. It carries where the value fails instead: the type, the
aggregate when there is one, and the paths of the fields that fail (`address.zip`; the value as
a whole when the path is empty), or that the validator threw, without what it threw. The
messages stay only in the `SchemaViolation` handed to the application that validated, in its
`issues`, for it to use as it sees fit; its `where` holds what the library uses.

| Where a value fails its schema                                 | What the other application gets                                                | What is kept and reported                                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| An item of the publisher's dump, in the publisher              | 500 `invalid-dump-item`: the type, the aggregate's id and version, the paths   | The publisher reports `invalid-dump-item` with the paths; the subscriber keeps the 500's message as its `lastError`     |
| An item of a page, in the subscriber                           | —                                                                              | `lastError`: `user.changed.v1 does not satisfy its schema at email`; after an hour, `subscribing-failing-for-an-hour`   |
| A delivered event, in the subscriber                           | 422 `event-does-not-satisfy-schema`: the event's position, its type, the paths | The publisher keeps the 422's message as its `lastError`; when the queue stops, `delivery-stopped` and `status` show it |
| An event of the inbox, in the subscriber, when it is processed | —                                                                              | `lastError`: `user.changed.v1 does not satisfy its schema at email`; when processing stops, `processing-stopped`        |
| An event the application records, in the publisher             | —                                                                              | Nothing: `record` fails, and returns the `SchemaViolation`, messages included, to the application that called it        |

**A path names fields, not data.** Each segment is a field's name as code writes one (`zip`,
`givenName`) or a position in a list (`items.2`). Any other segment is a key of the value
itself — a record keyed by email — and can be the very value refused, so it is written `*`:
`friends.*`. A record whose keys look like field names (`ana`, `Ana`) is not told apart from a
field, and its key goes as it is.

**Upgrading.** Both sides stop sending the messages only once both run this version: a
publisher not yet upgraded still sends them in its 500, and a subscriber not yet upgraded in its
422, and the other side keeps them as its `lastError`. A `lastError` stored before the upgrade —
a queue stopped with a 422, for instance — keeps its text until the queue moves again or is
resumed.

The cells: through the routes and the runners, `validator-messages.test.ts` (the 500, the 422,
the subscriber's own validator at start and processing, a validator that throws, `record`) and
`outcomes.test.ts` (the 500 for each rule); the paths themselves, the value as a whole and record
keys, `schema.test.ts`.

### What an error the library did not make leaves

Required by ALEXANDRIA-899 (2026-12-09), the other half of «What a validator says»: what the
storage throws, what an application's handler throws or rejects with, and what reaches
`nodeListener` thrown can quote a value — Postgres writes it into
`invalid input syntax for type uuid: "…"`, into the detail of a uniqueness violation
(`Key (email)=(…)`), and an application into what its triggers raise. So nothing the library
keeps as a last error, shows in `status`, prints on the command line, reports or answers over
HTTP carries the text of an error it did not make. It carries what failed — the operation, the
class of the error and its code: `the store failed to run a transaction: DatabaseError, code 23505`
— which tells one failure from another and is enough to look it up, without the data. A code is
kept only when it is a string that reads as one (letters, digits and `_ . : -`, up to 64):
Postgres's SQLSTATE, Prisma's `P2002`, Node's `ECONNREFUSED`; a number is not, because an id is
a number too. An error that throws when it is read — a getter, a revoked proxy — is kept as
`unreadable`, and nothing fails because of it.

**The error itself stays with the application.** It is the application's own diagnosis, so it
reaches the application's code and nothing else:

- where a failure is returned to the application's code — `record`, `status`, `resume`,
  `unsubscribe` — the `StoreFailure` carries it in `cause`, as before;
- where the library reports a failure that came from it, it hands it to the `FailureReporter` as
  the report's second argument, `origin`, apart from the failure: `report(failure, { error })`.
  The failure carries no text of an error the library did not make. Of the origin, decided by
  David on 2026-12-09, what goes to error tracking goes through `redactError`: the class, the
  code and the stack frames of the error and of every `cause` and every error an
  `AggregateError` gathers, never a message: a stack's first lines (`Name: message`, with
  every line of the message) are dropped by count, and of each frame only a function name and
  a file location that read as such are kept, anything else `<redacted>`. It is
  the rule for every application's reporter, identity-web-service's and
  alexandria-web-application's included. When the reporter fails, the failure goes to
  standard error with the class and code of what the reporter threw — never its text, which can
  quote the origin it was handed — and the origin does not. `toNodeListener` used on its own,
  without a reporter, writes only the failure: the error the handler threw, and its stack, go
  nowhere.

What a report still carries as text, written elsewhere than in the library: the `reason` a
handler declares, as it wrote it (below); the `message` of `credentials-rejected` and of
`subscription-refused`, which come from the identity provider and from the publisher's library
and describe this application's credentials and subscription.

| Where the error comes from                             | What is kept and reported                                                                                                                 | `origin` of the report                                   |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| The store, processing an event                         | `lastError`: `the store failed to <operation>: DatabaseError, code 23505`; after an hour, `processing-failing-for-an-hour`                | None: it is reported from what was kept, an hour later   |
| A handler that throws or rejects, processing an event  | `lastError`: `the handler of user.changed.v1 failed unexpectedly: DatabaseError, code 22P02`; when processing stops, `processing-stopped` | What the handler threw, on `processing-stopped`          |
| The store or a handler, subscribing (the initial copy) | The same texts as `lastError` of the subscribing state; after an hour, `subscribing-failing-for-an-hour`                                  | The error of the attempt that reaches the hour           |
| The store, under a runner                              | After an hour, `runner-failing-for-an-hour`, with `the store failed to <operation>: <class>, code <code>`                                 | What the store threw                                     |
| The command line's own database                        | `the database failed to <operation>: <class>, code <code>`, exit 1                                                                        | — (nothing is reported)                                  |
| What `nodeListener`'s handler threw or rejected with   | 500 `internal-error`, always the same; `request-failed` with `error: { className, code }`                                                 | What it threw                                            |
| What `Headers` threw building the `Request`            | 500 `internal-error`; `request-failed` with `error: { className: 'TypeError' }`                                                           | None: it quotes the header refused, which can be a token |

**What a handler declares is the application's text.** A `transient` or `permanent` failure a
handler returns is kept and reported with the `reason` it wrote, as it wrote it: the application
keeps it free of values — `describeError(cause)` gives the same class and code the library uses.

**Not changed, and why.** The texts that describe the network and the identity provider —
`fetch` failing, a token endpoint's `error_description`, the verifier's reasons — describe this
application's own calls and credentials, never an event nor a person, and stay as they are. The
message of an answer another application gives with the library's error shape is the library's
own text on the other side (see «What a validator says»); an answer from something in front of
it — a proxy, a framework's error handler — is not told apart.

**Upgrading** (decided by David on 2026-12-09: the stored texts are not rewritten). A
`lastError` stored before the upgrade keeps its text until its queue moves
again or is resumed, and `status` shows it meanwhile. A queue that was retrying at the upgrade
can report it once more, as `processing-failing-for-an-hour` or `delivery-failing-for-an-hour`,
when its hour comes before its next attempt. The stored texts are not rewritten: nothing that
has been reported is unreported by it, and a queue that moves stores the new text.

The cells: through the runners, `foreign-error-text.test.ts` (the store and a handler,
processing and subscribing, a runner, the command line, a declared reason, what is kept of each
kind of error); `nodeListener`, `http/node.test.ts`; against a real Postgres,
`tests/e2e/foreign-error-text.test.ts` (a handler throwing `invalid input syntax for type uuid`,
and a commit refused by a trigger that raises with the value).

### When the subscriber is taken off the allow list

Decided by David on 2026-12-09: taking an application off the publisher's list, or taking
a type away from it, cuts delivery. The publisher checks the list before each pass of
delivery, and before serving the initial copy or activating.

| State ↓      | The list no longer gives it every type it has                                                                                           | Resume while off the list | Back on the list                                                                                   |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------- |
| None         | Subscribing is refused: not authorized                                                                                                  | —                         | Subscribing works                                                                                  |
| Initial copy | The initial copy and the activation are refused: not authorized (403); it stays in initial copy, and after 24 h it is reported as stuck | Refused: not stopped      | The initial copy and the activation work again                                                     |
| Active       | Stopped at its next pass, nothing delivered; reported (`subscriber-no-longer-authorized`)                                               | —                         | —                                                                                                  |
| Stopped      | Stays stopped                                                                                                                           | Refused: not authorized   | Resumed only by hand, like any stopped queue; it catches up from where it stopped, nothing skipped |

## A declared subscription, in its subscriber, at start

The subscriber asks for each declared subscription at start, and again until it is confirmed;
the publisher answers with the subscription it has. What the subscriber does with the answer
depends on whether it knows that subscription — it has it stored, with the same id — and on its
declaration: one that **takes the initial copy** (`initialCopy` left out or `true`, for a
projection) or one that **only reacts** (`initialCopy: false`). The declaration is not stored:
each start follows the one it is deployed with. The protocol and the publisher are the same for
both.

| The publisher answers ↓ / the declaration →                                                   | Takes the initial copy                                                                                | Only reacts                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Created, in initial copy                                                                      | Stored; reads the initial copy, then activates                                                        | Stored; activates without reading: receives what is recorded from the registration on                                                                                                                            |
| In initial copy, and the subscriber knows it (it stopped mid-way, or the declaration changed) | Reads the initial copy from the start — the version rule absorbs what was read before — and activates | Activates without reading what is left; what the copy had already handed over stays where the handler put it                                                                                                     |
| In initial copy, and the subscriber does not know it (it stopped before storing it)           | Stored; reads the initial copy, then activates                                                        | Stored; activates without reading                                                                                                                                                                                |
| Active or stopped, and the subscriber knows it (a restart, the declaration changed or not)    | Confirmed; nothing read                                                                               | Confirmed; nothing read. A copy is taken only when a subscription starts: taking one for it is unsubscribing and subscribing again                                                                               |
| Active or stopped, and the subscriber does not know it (its database lost it)                 | Unsubscribes and subscribes again at once, to rebuild the copy; what was pending goes with it         | Takes it as its own, at the state it is in: what the publisher had pending for it is delivered, nothing skipped from its accepted mark on; what the lost database had received and not processed is gone with it |
| Refused, or no answer                                                                         | Retried, as «Who classifies a failure» says                                                           | The same                                                                                                                                                                                                         |

«Does not know it» also covers a subscriber that has **another** subscription stored for that
publisher — the publisher's was deleted, by hand or by unsubscribing there. Storing the new one
replaces the old one with its inbox, in both columns, as it did before `initialCopy` existed:
for a copy, the new initial copy and the version rule repair what is lost; for a reaction, what
that inbox held unprocessed is not reacted to. In both, once it is gone, what it held is
reported, as «Replacing or unsubscribing a subscription with its inbox» says.

Also refused at start, as a configuration error: an `initialCopy` that is neither `true` nor
`false`.

**Invariants.** From the deploy that declares it on, a subscription that only reacts never
reads the initial copy, so its handlers receive no state whose `origin.kind` is `initial-copy`;
it receives every event recorded from its registration on, as one that takes the copy does.
Storing the subscription and activating it happen only while the instance holds the runner's
lease: a pass that has lost it stops there, without counting it as a failure, so an instance
that lost the lease never replaces what the one that holds it is already receiving.

## Replacing or unsubscribing a subscription with its inbox, in its subscriber

Decided by David on 2026-12-09: report, then discard. A subscription that is replaced — another
one for its publisher is stored in its place, at start — or unsubscribed takes its inbox with it.
What that inbox had received and not processed is deleted with it and, once that deletion has
committed, reported once to the application's `FailureReporter`, as
`unprocessed-events-discarded`, with how many events and which: each one's publisher, type, id,
subject and position, in order of position, never its data. Those events are neither processed
first nor kept, and the replacement is not refused. Decided by David on 2026-12-09 as well: the
report names at most the first `MAX_DISCARDED_EVENTS_REPORTED` (1,000) in order of position;
`count` is always the whole number, and `truncated` says whether the list names fewer.

| How many it held | What the report names                                   |
| ---------------- | ------------------------------------------------------- |
| None             | No report                                               |
| 1 to 1,000       | Every one; `count` is how many; `truncated: false`      |
| More than 1,000  | The first 1,000; `count` is how many; `truncated: true` |

| Its inbox ↓ / what happens →        | Replaced by another subscription for its publisher                                                     | Unsubscribed (from the command line, or `unsubscribe`)                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Empty                               | Replaced; nothing reported                                                                             | Deleted; nothing reported                                                                                                                                    |
| With events not processed (running) | Replaced; reported (`unprocessed-events-discarded`, `cause: replaced`, by the new one's id); discarded | Deleted; reported (`unprocessed-events-discarded`, `cause: unsubscribed`); discarded                                                                         |
| With events not processed (stopped) | The same                                                                                               | The same                                                                                                                                                     |
| Its database fails                  | Nothing replaced, nothing reported; retried at the next pass, as «Who classifies a failure» says       | Nothing deleted here, nothing reported; refused with the reason, exit 1. The publisher's side is already gone: running it again deletes it here, and reports |
| The publisher does not answer       | Nothing replaced, nothing reported: subscribing is retried                                             | Nothing deleted, nothing reported; refused with the reason, exit 1                                                                                           |

**It opens no alert.** An alert resolves itself when its condition clears, and here there is no
condition that could clear: the subscription that replaced it, or none, goes on as the tables
above say, and nothing the library holds stays wrong. The report is the only trace of what was
lost. A reaction whose effect must still happen is repaired by hand, in the application's own
domain, from the events it names. Their data is no longer in the subscriber; the publisher keeps
an event in its log until every subscription of its type has accepted it and it is older than the
publisher's retention (`retentionMs`, 30 days by default), so for at most about that long it can still be read
there.

**Invariants.** What is reported is exactly what was deleted: reading the inbox and deleting it
happen in one transaction that holds the subscription's row, as receiving does, so nothing
arrives in between, and an event being processed at that moment is waited for and, once
processed, not reported. Only the count and the first 1,000 leave the database, however many
were deleted. The report is made only after that transaction commits. Under an
isolation level above read committed, that wait ends instead in a write conflict, which the
caller retries. If the deletion commits and its answer is lost — the connection drops at that
moment — the events are gone and nothing reports them; running `unsubscribe` again finds nothing
to delete, and reports nothing.

## A subscription's inbox, in its subscriber

| State ↓ / what happens →                     | A batch with greater positions              | A batch already received | An event that does not satisfy its schema                                        | Processed                     | A transient failure processing  | A permanent failure, after 5 retries | 1 h failing                      | Resume                   |
| -------------------------------------------- | ------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------- | ----------------------------- | ------------------------------- | ------------------------------------ | -------------------------------- | ------------------------ |
| Running (up to date, or with events pending) | Stored, mark moved; accepted up to its last | Accepted, nothing stored | Whole batch refused (422, with the paths that fail; permanent for the publisher) | Deleted; the next one follows | Retried, 1 s doubling up to 1 h | Stopped; reported                    | Reported, once; goes on retrying | Refused: not stopped     |
| Stopped                                      | Stored; accepted (it keeps receiving)       | Accepted, nothing stored | Whole batch refused                                                              | —                             | —                               | —                                    | —                                | Running, retried at once |

Also refused: a delivery to a subscription that does not exist, or that belongs to another
publisher; a batch out of order, over 100 events, or not a batch; an event of a type the
subscription does not have.

**Invariants.** The receiving mark only moves forward and is never deleted while the
subscription exists, so a repeat is recognised; events are processed in order of position;
processing an event and deleting it from the inbox commit together; nothing is ever skipped.

## Who classifies a failure

| Where                 | Transient: retried without end                                                                                          | Permanent: 5 retries in about 30 minutes, then the queue stops                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delivering            | No answer, a timeout, a 5xx, 408 or 429; the credential provider not answering; the database                            | The subscriber refusing (4xx other than 401 and 408), a batch over its body limit (413) included; an answer that makes no sense; the subscriber accepting nothing; credentials refused (401, or by the provider), which is also reported each time, and, when the refusal is an expired or invalid token, whose token is forgotten — once, until a call succeeds — so the next attempt asks for a new one; a misconfiguration (unknown application, another audience) keeps it, so retries do not spend the provider's token quota |
| Processing            | What the handler declares transient; the database (unavailable, a write conflict)                                       | What the handler declares permanent; an event that no longer satisfies its schema; a handler that throws or whose result rejects; no handler for the type                                                                                                                                                                                                                                                                                                                                                                          |
| Subscribing, at start | Everything is retried, refusals included, waiting 1 s doubling up to 1 h: a refusal clears once the publisher allows it | — (a refusal is reported once per streak; credentials refused, each time)                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Outcomes of each operation

- **Record**: recorded; the type is not published (_unknown event type_); the subject or version
  is invalid (_invalid event_); the data does not satisfy its schema; the database failed. Any
  failure fails the caller's operation, so neither the change nor the event stays.
- **A call to a route**: the caller is identified; or refused, 401, for a missing header, a
  malformed token, an invalid one (signature, issuer), an expired one, one for another audience,
  a person's token, or an application nobody listed; or 503 when the keys cannot be fetched.
  On every route, a body that is not JSON is refused (400) and a database that does not answer
  is 503, which the caller retries. A body larger than `maxRequestBodyBytes` (16 MiB unless the
  application sets it) is refused with 413 (`body-too-large`) and its reason, decided by David
  on 2026-12-09: when `Content-Length` already passes the limit, before reading any of it;
  without it, as soon as what has arrived passes the limit, without reading the rest. Only a
  caller already identified gets that far; anyone else is refused with 401 first. A body
  whose stream fails before its end — the caller went away — is refused (400,
  `unreadable-body`). The cells are in `http/request-body-limit.test.ts`. Through
  `nodeListener`, an answer the handler gives before the whole body was read — the 413, a 401,
  any refusal that does not read it — goes only once the rest has arrived and been dropped, with
  `Connection: close`, so the caller, which sends its whole body before reading, receives it
  (ALEXANDRIA-921, decided by David on 2026-12-09); before, the connection was closed on a body
  still arriving and the caller saw it broken, every other time. It lets at most four times
  `maxRequestBodyBytes` arrive in all, never less than 64 MiB, and waits for the rest at most
  15 seconds; past either the answer goes at once, the connection is closed behind it, and the
  caller may see it broken. A body that stops arriving because the caller went away gets no
  answer. When the handler fails instead of answering, its 500 does not wait for the rest: it
  goes at once with `Connection: close`. A request whose body the handler read whole, or with no
  body, keeps its connection. Through
  `nodeListener`, before the caller is identified, a request that cannot be read as one is
  refused with its reason and not reported — it is the caller's mistake: a `Host` that is not a
  host, or a target that is not a URL (400, `malformed-request`); a method a `Request` cannot
  carry, such as `TRACE` (405, `method-not-allowed`). Anything else that fails there is the
  application's defect, never the caller's: the `Request` not being built from what Node
  accepted, the handler throwing or rejecting instead of answering, or its answer not being
  written. It is a 500 whose body is always `internal-error`, "the request could not be
  answered" — what was thrown is never sent to the caller — or, when the headers had already
  gone, the connection is closed; and it is reported once, as `request-failed`, with the
  method, the path without its query, why it failed, whether the headers had gone, and the
  class and code of what was thrown — never the body, the headers nor what was thrown says. What
  the handler threw goes to the reporter apart, as the report's `origin`; what `Headers` threw
  when the `Request` was not built does not even go there, because it quotes the header it
  refused («What an error the library did not make leaves»).
  `createEventExchange` hands its `reporter` to `nodeListener`; `toNodeListener` called on its
  own, without one, writes the failure to standard error — without the error the handler threw —
  and so does a reporter that throws or rejects. Either way the process keeps serving; the cells are in `http/node.test.ts`.
- **Subscribe**: created (201); already existed (200); refused for an invalid request — no
  types, a delivery URL that is not HTTPS (400) — not authorized (403), unknown type (400) or
  different types (409); the publisher not answering (transient, retried).
- **Unsubscribe**: deleted (204); refused as not found (404) or not yours (403). From the
  subscriber, its own copy is deleted with its inbox, and what that inbox held unprocessed is
  reported (`unprocessed-events-discarded`).
- **Initial copy, a page**: served; refused as not found (404), not yours (403), no longer
  authorized (403), not in initial copy (409), a type outside the subscription (400), an invalid
  request — no type, a limit outside 1 to 500 (400); the publisher's read failing (503); an item
  that is not valid — no subject, no positive version, or data that does not satisfy its schema
  (500), which the publisher reports each time, as «When an item of the dump is not valid» says.
- **Activate**: active; no change when already active; refused when stopped (409), not found
  (404), not yours (403) or no longer authorized (403).
- **Deliver**: accepted up to N; refused (permanent); no answer or server error (transient);
  credentials refused (permanent, reported). A batch larger than the subscriber's
  `maxRequestBodyBytes` is one of the refusals: 413 is permanent, because sending it again
  cannot fix it, so the queue stops after its retries — five, in about thirty minutes —
  reported with `refused with 413 body-too-large: …` as its last error, which `status` shows. It
  resumes by hand once the subscriber has raised its limit, and nothing is skipped meanwhile.
  The publisher receives the 413 because the subscriber's `nodeListener` drops the rest of the
  body before answering («A call to a route»); a batch larger than four times the subscriber's
  limit, and than 64 MiB, or one that takes longer than 15 seconds to send — the publisher's own
  timeout too — may reach it as a broken connection instead: transient, retried without end,
  with «fetch failed» as its last error.
- **Process**: processed; transient; permanent; unexpected (permanent): no handler for the type,
  or a handler that throws or rejects, kept by the class and code of what it threw.
- **Obtain a credential**: the stored token, still valid; renewed; the provider not answering
  (transient); credentials refused (permanent, reported); a stored token that cannot be
  decrypted (discarded, and another is asked for).
- **Command line**: each command says what it did. Resuming what is not stopped, unsubscribing
  what does not exist, or acting on something that changed meanwhile, is refused with the
  reason and a non-zero exit.
- **Start**: refused while a type no longer published still has subscriptions, naming the
  subscribers.

## Availability

Decided by David on 2026-12-11 (decisions 18 and 19 of ALEXANDRIA-684, as changed that day):
each application signals its whole availability once a minute to its `AvailabilitySignal` — a
heartbeat, with `@code-sherpas/event-exchange-heartbeat` — from the runner that holds the
lease: the subscriber's runner when the application subscribes, the publisher's otherwise. It
signals at the start of each pass, and again each time a long pass checks the lease, before each
batch, page or event, so a large initial copy does not silence it. A single step — one handler —
that lasts longer than the heartbeat's grace does silence it, and the heartbeat alerts as down
until the next signal. The availability is `available`, or `unavailable` with every situation
that holds; each situation is worked out from what the library holds at that moment, so it
clears by itself once its condition no longer holds. The types are in
`packages/event-exchange/src/availability.ts`; the cells, in `availability.test.ts`, and end to
end, against a heartbeat over HTTP, in `tests/e2e/availability.test.ts`.

| Situation              | Holds while                                                                                                                                                          | Worked out from                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `queue-stopped`        | a delivery (publisher) or a processing (subscriber) is stopped                                                                                                       | the stored subscription                                              |
| `failing-for-an-hour`  | a delivery or a processing has been retrying for an hour or more; or a declared subscription has failed for an hour or more, for any other reason than the two below | the stored subscription; this instance's subscribing state           |
| `credentials-rejected` | the last delivery to a subscriber that still has a subscription, or the last attempt to subscribe, had this application's credentials refused                        | what this instance saw delivering; this instance's subscribing state |
| `subscription-refused` | the publisher refused a declared subscription in this streak, until it is accepted                                                                                   | this instance's subscribing state                                    |
| `initial-copy-stuck`   | a subscription has been in initial copy for 24 hours or more                                                                                                         | the stored subscription                                              |

Nothing else alerts: a retry, a failure shorter than an hour, a call this application refused,
the events a subscription discarded (there is no condition that could clear), a request
`nodeListener` could not answer.

| What happens ↓                                                           | What is signalled                                                                       |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| A minute has gone by since the last signal, and the pass holds the lease | The availability as it stands                                                           |
| Less than a minute                                                       | Nothing                                                                                 |
| The pass does not hold the lease                                         | Nothing: the instance that holds it signals                                             |
| The database does not answer                                             | Nothing, while it lasts: past the heartbeat's grace, the heartbeat alerts by itself     |
| No `availability` is configured                                          | Nothing, ever (tests and local development)                                             |
| `test-alert`, from the command line                                      | `unavailable` with a `test-alert`, then the availability as it stands, worked out again |

**Who signals.** The runner that holds the lease, so one instance per application signals and it
never contradicts another. An application that publishes and subscribes gives both of its
runners both leases, as one holder, taken in order, so they always run in the same instance; an
instance that cannot take every lease hands back the ones it took and runs nothing. What only
that instance knows — subscribing refused, credentials refused — is lost when another instance
takes over, after a deploy, until its first attempt finds it again: the alert can resolve and
open again in between.

**Outcomes of signalling.** Given; refused by the signal (a wrong URL, a heartbeat deleted):
reported at once as `availability-signal-failing`, once per streak; no answer, a timeout, a
server error, or a signal that throws: reported once it has lasted an hour, once per streak.
Either way the pass goes on, and the next minute signals again; a signal given starts a new
streak. From the command line, `test-alert` exits 1 when no signal is configured, or naming the
failure when the signal fails; it exits 0 having signalled the test situation.

## Time

| Event                                                                                                                      | Effect                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| A queue has failed for an hour                                                                                             | Reported once per failing streak; signalled as `failing-for-an-hour` until it recovers       |
| A minute has gone by since the last availability signal                                                                    | The availability is signalled again, by the instance that holds the lease                    |
| A subscription has been in initial copy for 24 hours                                                                       | Reported once; signalled as `initial-copy-stuck` until it activates                          |
| An event accepted by every subscription of its type is older than the retention (`retentionMs`, 30 days unless configured) | Deleted by the daily job, so up to a day later; one some subscription has not accepted stays |
| A token is within 5 minutes of expiring                                                                                    | Renewed instead of used                                                                      |
| A third of the runner's lease (10 s) has gone by during a pass                                                             | The pass renews it before its next batch, page or event                                      |
| The runner's lease expires (30 s without renewal)                                                                          | Another instance may take it; a pass that finds it lost stops at once                        |

The retention is the publisher's `retentionMs`, counted from when the event was recorded: a
positive whole number of milliseconds, 30 days (`DEFAULT_RETENTION_MS`) when left out, at most
`MAX_RETENTION_MS` (719,162 days, a technical bound so the cutoff is always a valid date); anything
else is refused at start, as a configuration error. The daily job can keep an event up to a day
past it. It is how long the content of an event a subscriber discarded — with an inbox lost when
its subscription was replaced or unsubscribed — can still be recovered from the publisher's log,
the only place it is left, and how long the personal data events carry lives there: raising it
keeps that data longer.
