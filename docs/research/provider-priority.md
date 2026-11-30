# Which auth providers to build next

Status: research note, November 2026.

## The question

Auth0 and generic OIDC are shipped. Which providers should get a native adapter next, and
in what order?

A provider earns a native adapter when it meets two tests. It must be widely used, and it
must expose a signed webhook or a documented API that reports authentication outcomes. A
browser-only provider already works through the generic OIDC adapter. A provider with no
observable auth events adds little beyond L1.

## Popularity

Three public measurements agree on the top group. They count different things, so read them
as a range, not a precise rank.

| Source | What it counts | Top group |
| --- | --- | --- |
| [runsonwhat, October 2026](https://www.runsonwhat.com/tools/authentication) | Companies with public evidence, such as DNS records and login subdomains | Auth0 39%, Microsoft Entra ID 23%, Okta 13%, Clerk 7.6%, SAP 6.0%, WorkOS 4.0%, Stytch 1.9% |
| [Stack Overflow Developer Survey 2026](https://survey.stackoverflow.co/2026/technology/data/sec-ops) | Developers who used a security tool for work in the past year | Auth0 29.7%, Okta 28.7%, Keycloak 18.6% |
| [Markaicode, November 2026](https://markaicode.com/ai-leaderboards/authentication-services/) | AI answers that named a vendor, not usage | Auth0, Clerk, WorkOS, Supabase, Firebase, Keycloak, Cognito, Okta |

The AI answer counts are the weakest evidence because they measure what assistants say, not
what teams run. They still show which names a developer is likely to ask for. Auth0 and Okta
lead enterprise use. Clerk leads new SaaS products. WorkOS leads B2B SSO. Keycloak leads
self-hosted deployments.

## What the feed contract can ingest today

The current `Feed` contract receives an HTTP request, verifies it, and parses a JSON body.
That fits providers that push webhooks. It does not fit providers that only expose a
polling API.

| Provider | Push feed | Signature | Auth outcomes in the feed | Fit |
| --- | --- | --- | --- | --- |
| Auth0 | Log Stream | Shared header or bearer | Success, failure, rate limit, token exchange | Shipped |
| Clerk | Webhook | Svix, Standard Webhooks | Session created and ended, user created | Native push |
| WorkOS | Webhook | `WorkOS-Signature`, HMAC-SHA256 | Every auth method succeeds or fails, session created or revoked | Native push |
| FusionAuth | Webhook | Shared header, custom header, or HS256 JWT | Login success and failure, registration, password reset | Native push |
| Stytch | Webhook | Svix | Organization, member, user and connection changes only | Weak |
| Supabase | Auth Hook | Standard Webhooks | Token issuance, password attempt, MFA attempt | Synchronous hook |
| Keycloak | Admin Events API | None, pull | Login events | Polling |
| Okta | System Log API | OAuth token, pull | Login events | Polling |
| Microsoft Entra ID | Graph sign-in logs | OAuth token, pull | Sign-in events | Polling |
| Amazon Cognito | CloudWatch or export | AWS credentials, pull | Auth events | Polling |
| Firebase Auth | Cloud Functions triggers | Google Cloud identity | Blocking and lifecycle events | No generic webhook |

Stytch is popular enough to consider, but its webhook catalog is about directory state, not
login attempts. It would add user and organization facts, not journey steps. Supabase Auth
Hooks run inside the login request and expect a response that changes the outcome, so they
belong behind a hook responder, not the ingest feed.

Keycloak, Okta, Entra ID and Cognito need a polling adapter. That is a runtime change, not a
new provider package. The stitcher already has a scheduler, but `Feed` has no fetch or
cursor contract. Building one adapter correctly means adding a pull source interface,
cursor storage and a first-run backfill boundary. That work should land once, then serve
every polling provider.

## Decision

Build three native push adapters now.

1. **Clerk** is the most used modern SaaS provider after the incumbents. Its Svix webhook is
   the cleanest signature scheme to support, and the same verifier covers Stytch and
   Supabase later.
2. **WorkOS** is the B2B SSO provider with the richest auth feed. It reports each method's
   success and failure with an error code, so it proves the neutral method and error maps.
3. **FusionAuth** is the strongest self-hosted option with a native login feed. It also
   proves the contract handles a second signature scheme without baking Svix into the core.

These three give one vendor SDK (Clerk), one enterprise SSO service (WorkOS) and one
self-hosted server (FusionAuth). The next provider should be Okta or Keycloak, and only
after the pull source interface exists.

## What shipped

`@auththread/clerk`, `@auththread/workos` and `@auththread/fusionauth` each export a server
adapter at the package root and a dependency-free browser helper at `/browser`. Each declares
L1 browser tracing and L2 event feed. Each has a green provider conformance suite.

Two contract changes made this possible.

- `FeedRequest` carries the raw body. Svix and WorkOS sign the exact bytes, so verifying a
  re-serialised JSON object would fail.
- `@auththread/adapter-kit` exposes `verifyStandardWebhook` and small HMAC, base64 and
  constant-time helpers. Clerk uses the verifier directly. WorkOS and FusionAuth compose the
  helpers with their own schemes.

## Correlation limit

None of the three feeds carries the auththread trace ID. A journey joins by user hash inside
the tenant and the two minute window. The app must emit `auth.user.hash` on a span for that
join to happen. Auth0 remains the only provider with an exact join, because its Log Stream
can carry `ext-trace_id`.

The next exact-join opportunity is WorkOS AuthKit state round trips or a signed provider
session lookup. That is a separate design, not a parser change.

## Follow-ups

- Add a pull source contract, then Okta System Log and Keycloak Admin Events.
- Add an Auth Hook responder so Supabase can report token issuance and password attempts
  without changing the auth outcome.
- Add config drift for Clerk and WorkOS. Both expose management APIs with connection and
  organization settings.
- Add a hosted-page capability where the provider allows script injection. None of these
  three does.
