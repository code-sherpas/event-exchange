---
'@code-sherpas/event-exchange': minor
'@code-sherpas/event-exchange-postgres': minor
'@code-sherpas/event-exchange-oauth2': minor
---

A subscription that is unsubscribed, or replaced at start by another subscription for the same publisher, no longer loses what its inbox had not processed in silence: the subscriber reports it to its `FailureReporter` as the new `ReportedFailure` kind `unprocessed-events-discarded`, once they are discarded — the subscription, its publisher, the cause (`replaced`, with the new subscription's id, or `unsubscribed`), how many events (`count`) and which: each one's publisher, type, id, subject and position, never its data. It names at most the first `MAX_DISCARDED_EVENTS_REPORTED` (1,000, exported) in order of position, with `truncated: true` when there were more. An empty inbox reports nothing.

A reporter that switches over `ReportedFailure['kind']` exhaustively has to decide the new kind. A `SubscriberStore` of your own has to return what it discarded: `replaceSubscription(subscription, namedAtMost)` now answers `inserted`, or `replaced` with the replaced id and a `DiscardedInbox` — how many events it deleted and the first `namedAtMost` in order of position — and `deleteSubscription(id, namedAtMost)` answers `deleted` with a `DiscardedInbox`, or `not-found`, reading and deleting the inbox in one transaction. The Postgres and in-memory stores do.
