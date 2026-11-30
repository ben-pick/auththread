# Adding a provider

A provider adapter is a package, not a fork. The conformance suite defines done.

## 1. Copy the contract

Implement `ProviderAdapter<Settings>` from `@auththread/adapter-kit`:

```ts
export interface ProviderAdapter<Settings> {
  id: string;
  capabilities: readonly Capability[];
  authorizeParams(traceId: TraceId): Record<string, string>;
  feeds?: readonly Feed<Settings>[];
  correlate(event: ProviderEvent, settings: Settings): Correlation;
  classify(event: ProviderEvent): { outcome?: Outcome; errorCode?: string };
  fetchConfig?(settings: Settings): Effect.Effect<ConfigSnapshot, ProviderError>;
}
```

Capabilities are `browser`, `event-feed`, `hooks`, `hosted-page` and `config`. Declare only
what you can back with a fixture.

## 2. Carry the trace ID

`authorizeParams` returns the query parameters that survive the authorize request. If the
provider has no mechanism, return `{}` and rely on the browser SDK's state round trip.

## 3. Normalise the feed

`feed.parse(body, context)` receives untrusted JSON and returns an
`Effect<ProviderEvent[], FeedError>`. Validate it with Effect `Schema`, map vendor codes to
neutral types, and hash every identifier with `context.hashUser`. Never keep a raw email,
user id or token.

`feed.verify` returns an `Effect<boolean, FeedError>` and must fail closed when its secret is
missing. Export the Effect adapter at the package root and any browser helper from a
`/browser` entry point, so the page bundle never imports Effect.

## 4. Join and classify

`correlate` returns `{ kind: "exact", traceId }` only when the payload really carries the
trace ID. Otherwise return hints. `classify` maps vendor error codes to `auth.error.code`.

## 5. Fetch a config snapshot

Declare the `config` capability only when `fetchConfig` returns a sealed snapshot. The
neutral shape lives in `@auththread/config`; adapter-kit re-exports the provider-facing
pieces:

```ts
interface ConfigSnapshot {
  version: "1";
  provider: string;
  fetchedAt: number;
  hash: string;
  connections: readonly ConnectionConfig[];
  hooks: readonly HookConfig[];
}
```

Normalise untrusted provider data into `connections` and `hooks`, then call
`sealConfigSnapshot(content, fetchedAt)`. Key connections by id and hooks by a stable id.
Use an explicit settings allowlist: a denylist leaks keys such as `decryptionKey`. A
certificate field is only a fingerprint over the normalised certificate body.

Conformance validates the snapshot shape, not the network. The adapter package must also
have a test that calls `fetchConfig` against a recorded Management API payload and asserts
the sealed snapshot, as `packages/providers/auth0/src/config.test.ts` does.

## 6. Prove it

Add recorded, redacted payloads and a test in your package:

```ts
const report = yield* runProviderConformance(adapter, fixtures);
expect(report.failures).toEqual([]);
```

Include the exact and hint cases, one invalid request, and the PII strings that must not
survive. A `config` adapter also needs a `config` fixture and a `configChange` fixture with
the exact change codes the diff must produce. Add an example with Docker compose where
possible, then add a row to the README matrix.

Adapters without a maintainer for 90 days move to experimental.
