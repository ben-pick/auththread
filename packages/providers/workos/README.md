# @auththread/workos

WorkOS AuthKit adapter: signed webhook events and browser tracing for WorkOS
sessions.

## Install

```sh
pnpm add @auththread/workos
```

## Capabilities

- **Browser level.** `workosBrowser` keys the journey on the browser SDK's own
  state round trip. AuthKit is a hosted redirect flow, so `authorizeParams`
  returns no provider-specific parameters.
- **Event feed level.** Signed WorkOS webhooks are verified and normalised into
  neutral provider events. WorkOS emits an authentication success per step, even when MFA is
  still pending, so those steps are recorded as provider events. `session.created` is the
  final login success.

## Usage

```ts
import { workosAdapter } from "@auththread/workos";

const settings = {
  feedSecret: "<WorkOS endpoint secret>",
};
```

Mount the feed under the adapter id at:

```text
POST /v1/providers/workos/webhook
```

The stitcher authenticates the request with the tenant API key before it verifies the WorkOS
signature. Send the key as `Authorization: Bearer <key>` or `x-auththread-key: <key>`. WorkOS
webhook endpoints cannot add that header, so put a relay in front that adds it and forwards
the raw body and the `WorkOS-Signature` header unchanged.

Create the endpoint in the WorkOS dashboard with the same URL, and configure the
endpoint secret it shows as `feedSecret`. The adapter verifies
`WorkOS-Signature: t=<unix_ms>, v1=<hex HMAC-SHA256>` over
`${t}.${rawBody}`, rejects timestamps more than 180 seconds from now, and fails
closed when no secret is configured.

## Join limit

WorkOS webhooks do not carry the auththread trace ID, so a webhook event cannot
join its journey exactly. Joins are inferred inside the tenant by the hashed
user identity (`auth.user.hash`) plus the two minute correlation window. The
application must emit `auth.user.hash` on a span for the inference to find a
journey; without it, the event stays unjoined.

## Documentation

See the [auththread repository](https://github.com/ben-pick/auththread) for setup,
conformance rules and the provider matrix.

## License

MIT
