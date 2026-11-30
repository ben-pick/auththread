# @auththread/clerk

Clerk adapter: signed webhooks and browser tracing for Clerk sessions.

## Capabilities

- **Browser level.** `clerkBrowser` keeps the browser edge dependency free. Clerk renders
  its auth UI inside the app, so `authorizeParams` returns no parameters.
- **Event feed level.** Clerk signs its webhooks with Svix (Standard Webhooks), and the feed
  verifies `webhook-*` and `svix-*` headers over the raw request body.

## Install

```sh
pnpm add @auththread/clerk
```

## Configure the feed

Mount the Clerk feed where the auththread server serves provider webhooks:

```text
POST /v1/providers/clerk/webhook
```

The stitcher authenticates the request with the tenant API key before it verifies the Clerk
signature. Send the key as `Authorization: Bearer <key>` or `x-auththread-key: <key>`. If the
Clerk dashboard cannot add that header, put a relay in front that adds it and forwards the raw
body and the `svix-*` headers unchanged.

In the Clerk dashboard, add a webhook endpoint that points at that URL, subscribe to the
session and user events, and copy the signing secret into the adapter settings:

```ts
const settings = {
  feedSecret: "whsec_...",
};
```

`verifyClerkWebhook` fails closed when `feedSecret` is missing or malformed, and rejects a
signature older than five minutes.

Clerk renders the sign-in UI in the app, so there is no OAuth callback URL. After Clerk's
`setActive` succeeds, call `auth.complete()` from `@auththread/browser`. It clears the pending
attempt and emits a successful callback span. Use `auth.callback(url)` only for redirect
flows.

## Join limit

Clerk webhooks do not carry the trace ID, so a journey joins by user hash inside the tenant
and the two minute window, and the app must emit `auth.user.hash` on a span for the join to
succeed.

## Documentation

See the [auththread repository](https://github.com/ben-pick/auththread) for setup, conformance rules and the provider matrix.

## License

MIT
