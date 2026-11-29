---
"@auththread/config": minor
"@auththread/adapter-kit": minor
"@auththread/auth0": minor
"@auththread/runtime-node": minor
"@auththread/runtime-cloudflare": minor
"@auththread/sdk": minor
---

Add provider configuration drift: a neutral snapshot and diff in
`@auththread/config`, an append-only ledger port, the Auth0 Management API
adapter, and Node SQLite and Cloudflare cron runtimes.

`ConfigSnapshot` now carries connections, strategies, certificates, claims and
hook metadata. `SettingsStore` gains `list()` so a runtime can enumerate the
tenants a cron should check. Both are required contract changes for a custom
provider adapter or settings store.
