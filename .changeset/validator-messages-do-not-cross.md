---
'@code-sherpas/event-exchange': minor
---

What a schema's validator says no longer leaves the application that validated, because a
validator may write the value it refused into its message — an email, a name — and the other
application keeps that message as its last error and reports it. Where the value fails goes
instead: the type, the aggregate and the paths of the fields that fail.

- The 500 `invalid-dump-item` a publisher answers reads
  `user.changed.v1: subject 4f0b…, version 4, does not satisfy its schema at email`
  (or `…: an item has no subject`, `…: subject 4f0b… has no positive version`). The subscriber
  keeps it as its `lastError` and reports it with `subscribing-failing-for-an-hour`, as before,
  now without the value.
- The 422 `event-does-not-satisfy-schema` a subscriber answers reads
  `event 42: user.changed.v1 does not satisfy its schema at email`. The publisher keeps it as its
  `lastError`, which `status` and `delivery-stopped` show.
- The subscriber's own `lastError`, and `subscribing-failing-for-an-hour` and
  `processing-stopped`, say `user.changed.v1 does not satisfy its schema at email` when its own
  validator refuses an item of a page or an event of its inbox.
- `SchemaViolation` has a new field, `where`: the paths that fail (`{ kind: 'paths', paths }`)
  or that the validator threw (`{ kind: 'validator-threw' }`), exported as
  `SchemaViolationWhere`. Its `issues` keep the validator's messages for the application that
  validated, such as the one `record` returns.
- The `does-not-satisfy-schema` item of the `invalid-dump-item` the publisher reports, and of
  `DumpFailure`, carries `where` too. `DumpFailure`'s `invalid-dump-item` no longer has a
  `problem`, and `ReceiveRefusal`'s `event-does-not-satisfy-schema` has `type` and `where` in
  place of `issues`.

A path names fields and positions only (`address.zip`, `items.2`); a segment that is not a
field's name — a key of a record keyed by email — is written `*`, because it can be the value
refused.

The routes, the status codes and the error codes are the same; only the messages change. Both
sides stop sending the messages once both run this version, and a `lastError` stored before the
upgrade keeps its text until its queue moves again or is resumed.
