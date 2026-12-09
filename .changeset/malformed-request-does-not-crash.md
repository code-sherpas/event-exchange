---
'@code-sherpas/event-exchange': patch
'@code-sherpas/event-exchange-postgres': patch
'@code-sherpas/event-exchange-oauth2': patch
---

`nodeListener` no longer brings the process down when a request cannot be read as one. A
`Host` that is not a host, or a target that is not a URL, is refused with 400
(`malformed-request`) and its reason; a method a `Request` cannot carry, such as `TRACE`, with
405; a handler that throws instead of answering, with 500. Before, any of them threw outside the
listener's promise and, behind `http.createServer`, ended the process — without credentials.
