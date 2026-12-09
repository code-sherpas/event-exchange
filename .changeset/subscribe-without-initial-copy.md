---
'@code-sherpas/event-exchange': minor
'@code-sherpas/event-exchange-postgres': minor
'@code-sherpas/event-exchange-oauth2': minor
---

A subscription that only reacts can be declared with `initialCopy: false`: it activates without reading the publisher's current state and receives what is recorded from the moment it was registered. Left out, `initialCopy` is `true` and nothing changes. The protocol and the publisher are the same.
