# @auththread/fusionauth

FusionAuth adapter: login webhooks, signed payloads and browser tracing.

## Capabilities

- **L1** browser tracing: the dependency-free helper at `@auththread/fusionauth/browser`
  returns no extra authorize params because FusionAuth uses a standard OAuth/OIDC redirect
  and the browser SDK already carries the journey through its own state round trip.
- **L2** event feed: login success, login failure and login suspicious, registration and
  password reset events from FusionAuth's login webhook.

## Install

```sh
pnpm add @auththread/fusionauth
```

## Feed setup

Mount the feed at `/v1/providers/fusionauth/webhook` and point FusionAuth's webhook at that
URL. The stitcher authenticates the request with the tenant API key before it verifies the
FusionAuth signature. Send the key as `Authorization: Bearer <key>` or
`x-auththread-key: <key>`. FusionAuth custom headers can carry it directly. Verify with
either option:

- **Shared header**: set `feedSecret` and send it in the `x-auththread-feed-secret` header
  (FusionAuth custom headers are supported).
- **Native signed JWT**: set `signingKey` to the HMAC key and let FusionAuth send
  `X-FusionAuth-Signature-JWT`. The adapter verifies the HS256 signature and that the
  `request_body_sha256` claim matches the raw body.

If both settings are present, either check may succeed. Only HS256 is supported: a token with
any other `alg` is rejected.

## Join limit

FusionAuth webhooks do not carry the trace ID, so joins are inferred by user hash inside the
tenant and the two minute window. The app must emit `auth.user.hash` on a span for that join
to happen.

## Documentation

See the [auththread repository](https://github.com/ben-pick/auththread) for setup, conformance rules and the provider matrix.

## License

MIT
