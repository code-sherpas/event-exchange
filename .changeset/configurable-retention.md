---
'@code-sherpas/event-exchange': minor
'@code-sherpas/event-exchange-postgres': minor
'@code-sherpas/event-exchange-oauth2': minor
---

The publisher keeps an event every subscription has accepted for 30 days by default, instead of
7, and `createEventExchange` takes `publisher.retentionMs` to choose another period
(`DEFAULT_RETENTION_MS` is exported). It is how long the content of an event a subscriber
discarded can still be recovered from the publisher's log, and how long the personal data events
carry lives there. The daily job can keep an event up to a day past it, and raising it keeps personal data longer.
A value that is not a positive whole number of milliseconds up to `MAX_RETENTION_MS` (719,162 days,
a technical bound so the cutoff is always a valid date; exported) — also in
`createPublisher`, which took `retentionMs` without checking it — fails with
`invalid-configuration`. An application that relied on events going after 7 days now keeps them
30 unless it sets `retentionMs`.
