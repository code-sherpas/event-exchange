# @code-sherpas/event-exchange-postgres

## 0.1.0

### Minor Changes

- fd4097c: First release: record events in the same transaction as the change, deliver them in order to every subscriber, take an initial copy and keep it converged with the version rule, without a broker. Storage in PostgreSQL and authentication with OAuth 2.0 client credentials, with a preset for Auth0.

### Patch Changes

- Updated dependencies [fd4097c]
  - @code-sherpas/event-exchange@0.1.0
