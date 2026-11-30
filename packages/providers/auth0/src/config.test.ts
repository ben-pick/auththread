import { it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";
import { auth0Adapter } from "./index.ts";

const CERT_BODY = "MIIBszCCAVmgAwIBAgIUY2VydGlmaWNhdGU=";
const CERT_PEM = `-----BEGIN CERTIFICATE-----\n${CERT_BODY}\n-----END CERTIFICATE-----`;

const richConnection = {
  id: "con_rich",
  name: "saml-connection",
  display_name: "SAML connection",
  strategy: "samlp",
  realms: ["realm.example.com", "example.com"],
  is_domain_connection: true,
  show_as_button: false,
  authentication: { active: true },
  connected_accounts: { active: false },
  options: {
    signingCert: CERT_PEM,
    cert: CERT_BODY,
    fieldsMap: { email: "email", groups: ["admins", "users"] },
    tokenURL: "https://example.com/oauth/token",
    authorizationURL: "https://example.com/authorize",
    scope: "openid profile",
    client_id: "client_abc",
    issuer: "https://issuer.example.com",
    client_secret: "shh",
    decryptionKey: `-----BEGIN ${"PRIVATE KEY"}-----\nMIIEvQIBADANBgkq\n-----END ${"PRIVATE KEY"}-----`,
    signing_key: { kid: "secret" },
    idpInitiated: { client_id: "client_abc" },
    attribute_map: { email: "email" },
    domain_aliases: ["alias.example.com"],
    thumbprints: ["AA:BB", "CC:DD"],
    prev_thumbprints: ["EE:FF"],
  },
};

const simpleConnection = (id: string) => ({
  id,
  name: id,
  strategy: "auth0",
  realms: [],
  options: {},
});

const action = {
  id: "act_1",
  name: "Track login",
  status: "enabled",
  runtime: "node22",
  supported_triggers: [
    { id: "post-login", version: "v2" },
    { id: "credentials-exchange", version: "v1" },
  ],
  version_id: "ver_1",
  updated_at: "2026-11-01T10:00:00.000Z",
};

const withFetch = <A, E, R>(
  handle: (url: URL) => unknown,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const original = globalThis.fetch;
  const stub: typeof fetch = async (input) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url,
    );
    return new Response(JSON.stringify(handle(url)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  globalThis.fetch = stub;
  return effect.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        globalThis.fetch = original;
      }),
    ),
  );
};

const pages = (url: URL): unknown => {
  if (url.pathname === "/api/v2/connections") {
    if (url.searchParams.get("from") === null) {
      return {
        connections: [
          richConnection,
          ...Array.from({ length: 99 }, (_, index) =>
            simpleConnection(`con_${index}`),
          ),
        ],
        next: "cursor",
      };
    }
    return { connections: [simpleConnection("con_last")] };
  }
  return { actions: [action] };
};

describe("auth0 fetchConfig", () => {
  it.effect("paginates connections and Actions and normalises them", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const snapshot = yield* withFetch(
        (url) => {
          requests.push(url.toString());
          return pages(url);
        },
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000);
          return yield* auth0Adapter.fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          }) ?? Effect.die("missing fetchConfig");
        }),
      );

      expect(snapshot.provider).toBe("auth0");
      expect(snapshot.connections).toHaveLength(101);
      expect(requests.some((url) => url.includes("from=cursor"))).toBe(true);
      expect(requests.some((url) => url.includes("page=0"))).toBe(true);

      const rich = snapshot.connections.find(
        (connection) => connection.id === "con_rich",
      );
      expect(rich).toMatchObject({
        name: "SAML connection",
        strategy: "samlp",
        protocol: "saml",
        enabled: true,
        domains: ["alias.example.com", "example.com", "realm.example.com"],
        claims: { email: "email", groups: ["admins", "users"] },
      });
      expect(rich?.signingCerts).toHaveLength(4);
      expect(rich?.settings).toMatchObject({
        tokenURL: "https://example.com/oauth/token",
        authorizationURL: "https://example.com/authorize",
        scope: "openid profile",
        client_id: "client_abc",
        issuer: "https://issuer.example.com",
        connected_accounts_active: false,
        is_domain_connection: true,
        show_as_button: false,
      });
      expect(rich?.settings).not.toHaveProperty("client_secret");
      expect(rich?.settings).not.toHaveProperty("decryptionKey");

      expect(snapshot.hooks).toEqual([
        {
          id: "act_1",
          name: "Track login",
          version: "ver_1",
          status: "enabled",
          runtime: "node22",
          triggers: ["credentials-exchange@v1", "post-login@v2"],
          updatedAt: Date.parse("2026-11-01T10:00:00.000Z"),
        },
      ]);
    }),
  );

  it.effect("paginates Actions and keeps every page", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const firstPage = Array.from({ length: 100 }, (_, index) => ({
        ...action,
        id: `act_0_${index}`,
        name: `Page 0 ${index}`,
      }));
      const secondPage = [{ ...action, id: "act_1_0", name: "Page 1 action" }];
      const snapshot = yield* withFetch(
        (url) => {
          requests.push(url.toString());
          if (url.pathname === "/api/v2/connections") {
            return { connections: [] };
          }
          return {
            actions:
              url.searchParams.get("page") === "0" ? firstPage : secondPage,
          };
        },
        auth0Adapter.fetchConfig?.({
          domain: "acme.auth0.com",
          managementToken: "token",
        }) ?? Effect.die("missing fetchConfig"),
      );

      expect(snapshot.hooks).toHaveLength(101);
      expect(requests.some((url) => url.includes("page=1"))).toBe(true);
      expect(snapshot.hooks.some((hook) => hook.id === "act_1_0")).toBe(true);
    }),
  );

  it.effect("refuses to truncate Actions at the page cap", () =>
    Effect.gen(function* () {
      const fullPage = Array.from({ length: 100 }, (_, index) => ({
        ...action,
        id: `act_${index}`,
      }));
      const error = yield* withFetch(
        (url) =>
          url.pathname === "/api/v2/connections"
            ? { connections: [] }
            : { actions: fullPage },
        auth0Adapter
          .fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          })
          .pipe(Effect.flip) ?? Effect.die("missing fetchConfig"),
      );
      expect(error.message).toContain("actions pagination exceeded 50 pages");
    }),
  );

  it.effect("never serialises private material", () =>
    Effect.gen(function* () {
      const snapshot = yield* withFetch(
        pages,
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000);
          return yield* auth0Adapter.fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          }) ?? Effect.die("missing fetchConfig");
        }),
      );
      const serialised = JSON.stringify(snapshot);
      expect(serialised).not.toContain("decryptionKey");
      expect(serialised).not.toContain("signing_key");
      expect(serialised).not.toContain("client_secret");
      expect(serialised).not.toContain("BEGIN PRIVATE KEY");
      expect(serialised).not.toContain("idpInitiated");
      expect(serialised).not.toContain("attribute_map");
    }),
  );

  it.effect("hashes the same content the same at different clock times", () =>
    Effect.gen(function* () {
      const first = yield* withFetch(
        pages,
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000);
          return yield* auth0Adapter.fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          }) ?? Effect.die("missing fetchConfig");
        }),
      );
      const second = yield* withFetch(
        pages,
        Effect.gen(function* () {
          yield* TestClock.setTime(2_000);
          return yield* auth0Adapter.fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          }) ?? Effect.die("missing fetchConfig");
        }),
      );
      expect(first.fetchedAt).toBe(1_000);
      expect(second.fetchedAt).toBe(2_000);
      expect(second.hash).toBe(first.hash);
    }),
  );

  it.effect("fails an empty connections body instead of baselining", () =>
    Effect.gen(function* () {
      const error = yield* withFetch(
        (url) =>
          url.pathname === "/api/v2/connections" ? {} : { actions: [] },
        auth0Adapter
          .fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          })
          .pipe(Effect.flip) ?? Effect.die("missing fetchConfig"),
      );
      expect(error.message).toContain("invalid auth0 connections response");
    }),
  );

  it.effect("fails an empty Actions body instead of removing every hook", () =>
    Effect.gen(function* () {
      const error = yield* withFetch(
        (url) =>
          url.pathname === "/api/v2/connections" ? { connections: [] } : {},
        auth0Adapter
          .fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          })
          .pipe(Effect.flip) ?? Effect.die("missing fetchConfig"),
      );
      expect(error.message).toContain("invalid auth0 actions response");
    }),
  );

  it.effect("fails an Action without an id", () =>
    Effect.gen(function* () {
      const error = yield* withFetch(
        (url) =>
          url.pathname === "/api/v2/connections"
            ? { connections: [] }
            : { actions: [{ name: "No id" }] },
        auth0Adapter
          .fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          })
          .pipe(Effect.flip) ?? Effect.die("missing fetchConfig"),
      );
      expect(error.message).toContain("invalid auth0 actions response");
    }),
  );

  it.effect("fails a connection without options", () =>
    Effect.gen(function* () {
      const error = yield* withFetch(
        (url) =>
          url.pathname === "/api/v2/connections"
            ? { connections: [{ id: "bad", strategy: "auth0" }] }
            : { actions: [] },
        auth0Adapter
          .fetchConfig?.({
            domain: "acme.auth0.com",
            managementToken: "token",
          })
          .pipe(Effect.flip) ?? Effect.die("missing fetchConfig"),
      );
      expect(error.message).toContain("read:connections_options");
    }),
  );
});
