# @code-sherpas/event-exchange-postgres

## 0.2.0

### Minor Changes

- 835639e: A subscription that only reacts can be declared with `initialCopy: false`: it activates without reading the publisher's current state and receives what is recorded from the moment it was registered. Left out, `initialCopy` is `true` and nothing changes. The protocol and the publisher are the same.

### Patch Changes

- ee8a3d6: `nodeListener` no longer brings the process down when a request cannot be read as one. A
  `Host` that is not a host, or a target that is not a URL, is refused with 400
  (`malformed-request`) and its reason; a method a `Request` cannot carry, such as `TRACE`, with
  405; a handler that throws instead of answering, with 500. Before, any of them threw outside the
  listener's promise and, behind `http.createServer`, ended the process — without credentials.

## 0.1.1

### Patch Changes

- f94771d: The three packages share one version, always. `@code-sherpas/event-exchange-postgres` and `@code-sherpas/event-exchange-oauth2` accept any 0.x of the core as a peer, instead of only the version they were released with: the 1.0.0 published by mistake is withdrawn.

## 0.1.0

### Minor Changes

- fd4097c: First release: record events in the same transaction as the change, deliver them in order to every subscriber, take an initial copy and keep it converged with the version rule, without a broker. Storage in PostgreSQL and authentication with OAuth 2.0 client credentials, with a preset for Auth0.

### Patch Changes

- Updated dependencies [fd4097c]
  - @code-sherpas/event-exchange@0.1.0
