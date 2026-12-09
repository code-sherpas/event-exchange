---
'@code-sherpas/event-exchange': minor
---

The publisher reports an item of its own dump that is not valid as soon as a subscriber asks for
the page that holds it, with a new `ReportedFailure`, `invalid-dump-item`: the subscription, the
subscriber, the type with its version and the aggregate's id (and its version, when it has a
positive one), never its data. Until now it learnt of it only 24 hours later, through
`initial-copy-stuck`. It is reported each time the page is asked for, and the subscriber is
refused as before. A `FailureReporter` that branches on every kind has one more to decide, and
the `invalid-dump-item` variant of `DumpFailure` now carries that `item` too.
