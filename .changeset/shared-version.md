---
'@code-sherpas/event-exchange': patch
'@code-sherpas/event-exchange-postgres': patch
'@code-sherpas/event-exchange-oauth2': patch
---

The three packages share one version, always. `@code-sherpas/event-exchange-postgres` and `@code-sherpas/event-exchange-oauth2` accept any 0.x of the core as a peer, instead of only the version they were released with: the 1.0.0 published by mistake is withdrawn.
