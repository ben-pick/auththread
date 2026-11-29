---
id: "0015"
title: "Provider configuration drift uses a neutral snapshot and an append-only ledger"
scope:
  - "packages/core/config/**"
  - "packages/core/adapter-kit/**"
  - "packages/providers/auth0/**"
  - "packages/runtimes/node/**"
  - "packages/runtimes/cloudflare/**"
  - "packages/sdk/**"
  - "apps/server/**"
  - "templates/cloudflare-worker/**"
  - "examples/cloudflare-worker/**"
  - "examples/local-compose/**"
enforced-by:
  - "packages/core/adapter-kit/src/conformance/provider.ts"
  - "packages/core/config/src/config.test.ts"
  - "pnpm boundaries"
---

# 0015. Provider configuration drift uses a neutral snapshot and an append-only ledger

## Outcome

- `@auththread/config` owns the neutral `ConfigSnapshot`, `configDigest`, `diffConfig` and
  `checkConfigDrift`. The snapshot version is `"1"`. Connections carry an id, a provider
  strategy, a derived protocol hint, optional enabled state, sorted domains, signing
  certificate fingerprints, ordered claims and an allow-listed settings record. Hooks carry
  a stable id, name, version and optional status, runtime, sorted triggers and timestamp.
- The store port is append-only: `latest(tenant, provider)` and `append(tenant, provider,
  snapshot)`. Memory, SQLite and Durable Object implementations share it. There is no compare
  and swap, no expected hash and no conflict result.
- The runner reads the latest snapshot. It skips when the hash is unchanged. Otherwise it
  calls `onDrift` and then appends. This is at-least-once: a crash or a rejected callback
  re-notifies on the next run, so duplicates are acceptable and loss is not.
- Auth0 reads connections with checkpoint pagination and Actions with page pagination, each
  capped at 50 pages. Every Management API call has a 15 second abort. Connections without an
  `options` object fail with a `read:connections_options` scope hint instead of producing an
  empty snapshot.
- Auth0 keeps only an explicit settings allowlist. Unknown option keys, `signing_key`,
  `idpInitiated` and `attribute_map` are dropped. `decryptionKey`, `client_secret` and private
  keys never enter a snapshot.
- A certificate fingerprint is SHA-256 over the normalised certificate body, not an X.509
  thumbprint. PEM, base64 DER and ADFS `thumbprints` normalise into the same field. Rotation
  is an add plus a remove.
- Hook identity is the provider id, not the display name. SAML `fieldsMap` arrays keep their
  order because they are ordered fallbacks. Claim arrays therefore compare in order; domains,
  certificates and hook triggers are sorted when built.
- Node runs the drift loop in the server process and stores the ledger in the existing SQLite
  database. The job is scoped to the server lifetime.
- Cloudflare runs drift from a Worker cron. One `ConfigDurableObject` per tenant stores an
  append-only key per snapshot under `config:<provider>:<padded seq>`. The object is
  serialized, so sequence assignment needs no lock and no alarm. KV is not used.
- Auth0 `attribute_map` is out of scope for v1. The paid product owns probes, history,
  alerting and pricing.

## Rules

- `fetchedAt` never enters the digest or the diff. Omitted optional fields are absent, not
  "now".
- A secret never enters `settings`. Provider adapters use an allowlist, not a denylist.
- The config capability requires a conformance snapshot fixture and a non-empty
  `configChange` fixture with the exact change codes.
- Drift never sits in the login path. A provider or store failure is counted per target and
  never aborts another target or the server.
- Core `@auththread/config` does not import providers, runtimes or sinks. `adapter-kit` may
  import it; it may not import adapter-kit back.
- A store failure after a notification is not a reason to suppress the next notification.
- No KV for the ledger. Eventual consistency cannot support a read-then-append history.
- The version of a stored snapshot must match the version of the fetched snapshot before
  diffing. A mismatch is a per-target failure.

## Why

Configuration changes explain login failures that no request trace can show. A neutral
snapshot and a deterministic diff keep the alert contract stable across providers, while an
append-only ledger keeps the write path simple on both SQLite and Durable Object storage.
