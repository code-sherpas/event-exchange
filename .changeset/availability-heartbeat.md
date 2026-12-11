---
'@code-sherpas/event-exchange': minor
'@code-sherpas/event-exchange-postgres': minor
'@code-sherpas/event-exchange-oauth2': minor
'@code-sherpas/event-exchange-heartbeat': minor
---

Alerts that resolve themselves (ALEXANDRIA-708). The runner that holds the lease signals the
application's availability once a minute to an `AvailabilitySignal` given as `availability`:
`available`, or `unavailable` with every situation that needs a person — a queue stopped, a
queue failing for an hour, credentials refused, a subscription refused at start, an initial copy
stuck for 24 hours. The new package `@code-sherpas/event-exchange-heartbeat` signals to a
heartbeat (`GET <url>`, `POST <url>/fail`), such as Better Stack's. The command line gains
`test-alert`, and a refused or silent signal is reported as `availability-signal-failing`. An
application that publishes and subscribes now runs both runners in the instance that holds both
leases.
