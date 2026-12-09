---
'@code-sherpas/event-exchange': minor
---

What the storage, an application's handler or anything else of the application throws no longer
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
