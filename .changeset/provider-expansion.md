---
"@auththread/schema": minor
"@auththread/browser": minor
"@auththread/adapter-kit": minor
"@auththread/stitcher": minor
"@auththread/clerk": minor
"@auththread/workos": minor
"@auththread/fusionauth": minor
---

Add Clerk, WorkOS and FusionAuth provider adapters.

`FeedRequest` now carries the raw request body so a provider that signs the exact bytes can
verify a request before JSON parsing. The stitcher reads the body once, passes the same text
to `verify`, then passes the decoded JSON to `parse`. `@auththread/adapter-kit` adds a
Standard Webhooks verifier, HMAC helpers and constant-time comparison.

Clerk ingests Svix webhooks for sessions and users. WorkOS ingests AuthKit authentication,
session and user events with per-method outcomes and error codes. FusionAuth ingests login,
registration and password reset events, with a shared header secret or an HS256 signed JWT.

Journey derivation now honors `auth.journey.kind` and `auth.outcome` carried by a provider
event, so a password reset can derive as a reset journey with a success outcome. Event
signals are scoped to the journey kind, so a reset success cannot turn a failed login into a
success.

`@auththread/browser` adds `complete()` for inline sign-ins that have no OAuth code. Clerk
uses it after its own UI completes instead of calling `callback()` with a missing code.
