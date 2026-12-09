---
'@code-sherpas/event-exchange': minor
'@code-sherpas/event-exchange-postgres': minor
'@code-sherpas/event-exchange-oauth2': minor
---

`nodeListener` reports the 500 it answers when a request cannot be answered because of a defect, and no longer sends what was thrown to the caller. A 500 the handler itself answers, such as `invalid-dump-item`, is unchanged.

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
