---
'@code-sherpas/event-exchange': patch
---

A `FailureReporter` that throws, or is `async` and rejects, no longer stops the publisher's or the subscriber's runner, nor cuts a delivery, a processing or a subscription short: what was reporting goes on as if it had reported, and the failure it could not report is written to standard error with what the reporter threw or rejected with. Before, a reporter that threw left a pass unfinished — the state it was saving was lost and the runner stopped scheduling passes — and one that rejected left an unhandled rejection, which ends a Node process.
