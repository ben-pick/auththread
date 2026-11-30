---
id: "0015"
title: "Webhook feeds verify signatures over the raw body"
scope:
  - "packages/core/adapter-kit/**"
  - "packages/core/stitcher/src/**"
  - "packages/providers/*/src/feed.ts"
enforced-by:
  - "packages/core/adapter-kit/src/webhook.test.ts"
  - "packages/core/stitcher/src/stitcher.test.ts"
---

# 0015. Webhook feeds verify signatures over the raw body

## Outcome

- `FeedRequest` carries `{ headers, body }`. `body` is the exact request text.
- The stitcher reads the body once, passes the exact string to `Feed.verify`, then decodes
  the JSON once and passes the value to `Feed.parse`.
- `@auththread/adapter-kit` exports `verifyStandardWebhook` for Svix and Standard Webhooks
  senders, plus HMAC, base64 and constant-time helpers for provider-specific schemes.
- Clerk uses the shared verifier. WorkOS and FusionAuth implement their own scheme in their
  provider package on top of the shared helpers.

## Rules

- A feed that signs the payload must verify `request.body`. It must not parse and
  re-serialise the JSON first, because the signature covers the exact bytes.
- `Feed.parse` owns schema validation. It never decodes JSON text and never verifies a
  signature.
- `ParseContext.request` carries the verified request when an adapter needs a provider
  header, such as the Svix message id.
- A verifier fails closed when its secret or key is missing, malformed or empty.
- Provider-specific signature formats live in the provider package. Only schemes shared by
  several providers belong in `adapter-kit`.
- The stitcher does not expose the raw body to sinks or wide events.

## Why

Svix and Standard Webhooks sign `id.timestamp.body` with HMAC-SHA256. WorkOS signs
`timestamp.body`. Any whitespace, key order or encoding change during a parse and re-serialise
breaks the signature. Carrying the raw text in the request keeps verification at the boundary
and leaves the parser with one job.
