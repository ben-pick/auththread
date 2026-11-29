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

In the Clerk dashboard, add a webhook endpoint that points at that URL, subscribe to the
session and user events, and copy the signing secret into the adapter settings:

```ts
const settings = {
  feedSecret: "whsec_...",
};
```

`verifyClerkWebhook` fails closed when `feedSecret` is missing or malformed, and rejects a
signature older than five minutes.

## Join limit

Clerk webhooks do not carry the trace ID, so a journey joins by user hash inside the tenant
and the two minute window, and the app must emit `auth.user.hash` on a span for the join to
succeed.

## Documentation

See the [auththread repository](https://github.com/ben-pick/auththread) for setup, conformance rules and the provider matrix.

## License

MIT
