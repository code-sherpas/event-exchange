---
'@code-sherpas/event-exchange': minor
'@code-sherpas/event-exchange-postgres': minor
'@code-sherpas/event-exchange-oauth2': minor
---

The routes no longer read a request's body without limit. `maxRequestBodyBytes`, a new option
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
