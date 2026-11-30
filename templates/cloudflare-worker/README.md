# Cloudflare Worker template

A thin Worker shell around `@auththread/sdk/cloudflare`. The SDK owns the
stitcher, the Durable Object and the routing; this template owns configuration
and deployment.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ben-pick/auththread/tree/main/templates/cloudflare-worker)

## Local development

```sh
cp .dev.vars.example .dev.vars
# edit .dev.vars
npm install
npx wrangler dev
```

## Deploy

```sh
npx wrangler secret put AUTHTHREAD_TENANTS
npx wrangler deploy
```

The Durable Object binding is `JOURNEY`; the class is `JourneyDurableObject`.
Each tenant gets one object named after the tenant. `AUTHTHREAD_TENANTS` is a
secret and has the same shape as the Node config:

```json
{
  "tenants": [
    {
      "tenant": "demo",
      "provider": "oidc",
      "apiKey": "at_replace_me",
      "salt": "replace-with-a-long-random-salt"
    }
  ]
}
```

Use a custom domain if you later add the Auth0 Universal Login page snippet.
The Worker surface is `/v1/spans`, `/v1/compact-spans`, `/v1/events` and
`/v1/providers/<provider>/...`.

## Config drift

The Worker runs a cron trigger every 15 minutes. It fetches Auth0 connections
and Actions, compares them with the last snapshot in a `ConfigDurableObject`
named after the tenant, and logs each change. There is no KV namespace and no
extra secret: the ledger lives in the object storage and the tenant secret
already carries the provider settings.

The Auth0 Management API token needs `read:connections`,
`read:connections_options` and `read:actions`. A tenant whose provider has no
`fetchConfig` is skipped; an unknown provider fails that tenant without
stopping the others.

A large tenant list needs a Queue or Workflow, because a scheduled invocation
has a wall-clock limit. The template uses concurrency 1 for that reason.

Do not use a monorepo root for the Deploy button: Cloudflare requires the
target subdirectory to be self-contained. This template is.
