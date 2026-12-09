---
'@code-sherpas/event-exchange': patch
---

A delivery larger than the subscriber's `maxRequestBodyBytes` reaches the publisher as the 413 it is, every time, and no longer as a broken connection every other time (ALEXANDRIA-921). When a route answers before reading the whole body, `nodeListener` now lets the rest arrive and drops it, keeping none of it, and only then answers, with `Connection: close`: before, it closed the connection on a body still arriving, so the publisher counted half its attempts as transient and its queue took hours to stop instead of about thirty minutes, with «fetch failed» as its reason. It lets at most four times `maxRequestBodyBytes` arrive in all, never less than 64 MiB (`DEFAULT_MAX_DISCARDED_BODY_BYTES`); a larger body is answered at once and its connection closed behind it, and its sender may still see it broken. The connections of refused requests no longer stay open.
