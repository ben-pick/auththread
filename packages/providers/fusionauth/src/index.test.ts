import { runProviderConformance } from "@auththread/adapter-kit";
import { type ProviderEvent, parseTraceId } from "@auththread/schema";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import {
  classifyFusionAuthType,
  FUSIONAUTH_FEED_SECRET_HEADER,
  FUSIONAUTH_SIGNATURE_HEADER,
  fusionAuthAdapter,
  parseFusionAuthWebhook,
  verifyFusionAuthWebhook,
} from "./index.ts";

const encoder = new TextEncoder();
const at = 1_764_000_000_000;
const hashUser = (value: string) => `u_${value.length}`;

const loginSuccess = {
  event: {
    id: "fa_login_success",
    type: "user.login.success",
    createInstant: at,
    authenticationType: "PASSWORD",
    applicationId: "app_1",
    tenantId: "tenant_acme",
    info: {
      ipAddress: "203.0.113.7",
      userAgent: "Mozilla/5.0 (Macintosh)",
    },
    user: { id: "fa_user_123", email: "alice@example.com" },
  },
};

const loginFailure = {
  event: {
    id: "fa_login_failed",
    type: "user.login.failed",
    createInstant: at + 1_000,
    authenticationType: "PASSWORD",
    tenantId: "tenant_acme",
    user: { id: "fa_user_123", email: "alice@example.com" },
    reason: {
      code: "invalid_password",
      message: "The password was incorrect",
    },
  },
};

const registrationCreate = {
  event: {
    id: "fa_registration",
    type: "user.registration.create",
    createInstant: at + 2_000,
    authenticationType: "GOOGLE",
    tenantId: "tenant_acme",
    user: { id: "fa_user_456", email: "bob@example.com" },
  },
};

const registrationComplete = {
  event: {
    id: "fa_registration_complete",
    type: "user.registration.create.complete",
    createInstant: at + 2_100,
    authenticationType: "GOOGLE",
    tenantId: "tenant_acme",
    user: { id: "fa_user_456", email: "bob@example.com" },
  },
};

const envelope = (event: Record<string, unknown>) => ({ event });

const hintEvent: ProviderEvent = {
  id: "fusionauth_hint",
  provider: "fusionauth",
  tenant: "tenant_acme",
  type: "login_failure",
  atMs: 1,
  hints: { userHash: "u_11" },
  attributes: { "auth.error.vendor_code": "invalid_password" },
};

const arrayBufferOf = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

const base64Encode = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes));

const base64UrlEncode = (bytes: Uint8Array): string =>
  base64Encode(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const sha256Base64 = async (body: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    arrayBufferOf(encoder.encode(body)),
  );
  return base64Encode(new Uint8Array(digest));
};

/** Independent signer: never route the test through the adapter-kit helpers. */
const signJwt = async (
  body: string,
  key: string,
  header: Record<string, unknown> = { alg: "HS256", typ: "JWT" },
): Promise<string> => {
  const encodedHeader = base64UrlEncode(encoder.encode(JSON.stringify(header)));
  const encodedPayload = base64UrlEncode(
    encoder.encode(
      JSON.stringify({ request_body_sha256: await sha256Base64(body) }),
    ),
  );
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    arrayBufferOf(encoder.encode(key)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await globalThis.crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    arrayBufferOf(encoder.encode(signingInput)),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
};

describe("parseFusionAuthWebhook", () => {
  it.effect("normalises a login success without keeping identifiers", () =>
    Effect.gen(function* () {
      const [event] = yield* parseFusionAuthWebhook(loginSuccess, { hashUser });

      expect(event).toMatchObject({
        id: "fusionauth_fa_login_success",
        provider: "fusionauth",
        tenant: "",
        type: "login_success",
        atMs: at,
        hints: { userHash: "u_11" },
        attributes: {
          "auth.provider": "fusionauth",
          "auth.method": "password",
          "auth.method.vendor_name": "PASSWORD",
          "auth.user.hash": "u_11",
        },
      });

      const serialised = JSON.stringify(event);
      expect(serialised).not.toContain("alice@example.com");
      expect(serialised).not.toContain("fa_user_123");
      expect(serialised).not.toContain("203.0.113.7");
      expect(serialised).not.toContain("Mozilla/5.0");
    }),
  );

  it.effect("keeps the failure reason code and marks the provider source", () =>
    Effect.gen(function* () {
      const [event] = yield* parseFusionAuthWebhook(loginFailure, { hashUser });

      expect(event?.type).toBe("login_failure");
      expect(event?.attributes["auth.error.vendor_code"]).toBe(
        "invalid_password",
      );
      expect(event?.attributes["auth.error.source"]).toBe("provider");
      expect(JSON.stringify(event)).not.toContain("The password was incorrect");
    }),
  );

  it.effect(
    "waits for the completed registration before declaring signup",
    () =>
      Effect.gen(function* () {
        const [created] = yield* parseFusionAuthWebhook(registrationCreate, {
          hashUser,
        });
        const [complete] = yield* parseFusionAuthWebhook(registrationComplete, {
          hashUser,
        });

        expect(created?.type).toBe("provider_event");
        expect(created?.attributes["auth.journey.kind"]).toBe("signup");
        expect(complete?.type).toBe("signup_success");
        expect(complete?.attributes["auth.journey.kind"]).toBe("signup");
      }),
  );

  it.effect("keeps a suspicious login recognisable", () =>
    Effect.gen(function* () {
      const [event] = yield* parseFusionAuthWebhook(
        envelope({
          id: "suspicious",
          type: "user.login.suspicious",
          createInstant: at,
          user: { id: "fa_user_123" },
        }),
        { hashUser },
      );

      expect(event?.type).toBe("provider_event");
      expect(event?.attributes["auth.error.vendor_code"]).toBe(
        "user.login.suspicious",
      );
      expect(event?.attributes["auth.error.source"]).toBe("provider");
    }),
  );

  it.effect("maps PASSWORD, GOOGLE and SAMLv2 to neutral methods", () =>
    Effect.gen(function* () {
      const [password] = yield* parseFusionAuthWebhook(
        envelope({
          id: "method_password",
          type: "user.login.success",
          createInstant: at,
          authenticationType: "PASSWORD",
        }),
        { hashUser },
      );
      const [google] = yield* parseFusionAuthWebhook(
        envelope({
          id: "method_google",
          type: "user.login.success",
          createInstant: at,
          authenticationType: "GOOGLE",
        }),
        { hashUser },
      );
      const [saml] = yield* parseFusionAuthWebhook(
        envelope({
          id: "method_saml",
          type: "user.login.success",
          createInstant: at,
          authenticationType: "SAMLv2",
        }),
        { hashUser },
      );

      expect(password?.attributes["auth.method"]).toBe("password");
      expect(google?.attributes["auth.method"]).toBe("social");
      expect(saml?.attributes["auth.method"]).toBe("enterprise_sso");
      expect(password?.attributes["auth.method.vendor_name"]).toBe("PASSWORD");
      expect(google?.attributes["auth.method.vendor_name"]).toBe("GOOGLE");
      expect(saml?.attributes["auth.method.vendor_name"]).toBe("SAMLv2");
    }),
  );

  it.effect("maps the documented alternate method spellings", () =>
    Effect.gen(function* () {
      const cases = [
        ["WebAuthn", "passkey"],
        ["OPENID_CONNECT", "enterprise_sso"],
        ["EpicGames", "social"],
        ["Xbox", "social"],
      ] as const;

      for (const [vendor, neutral] of cases) {
        const [event] = yield* parseFusionAuthWebhook(
          envelope({
            id: `method_${vendor}`,
            type: "user.login.success",
            createInstant: at,
            authenticationType: vendor,
          }),
          { hashUser },
        );
        expect(event?.attributes["auth.method"]).toBe(neutral);
      }
    }),
  );

  it.effect(
    "keeps an unknown authentication type as the vendor value only",
    () =>
      Effect.gen(function* () {
        const [event] = yield* parseFusionAuthWebhook(
          envelope({
            id: "method_unknown",
            type: "user.login.success",
            createInstant: at,
            authenticationType: "CUSTOM_METHOD",
          }),
          { hashUser },
        );

        expect(event?.attributes["auth.method"]).toBeUndefined();
        expect(event?.attributes["auth.method.vendor_name"]).toBe(
          "CUSTOM_METHOD",
        );
      }),
  );

  it.effect("maps a password reset to a reset journey event", () =>
    Effect.gen(function* () {
      const [event] = yield* parseFusionAuthWebhook(
        envelope({
          id: "reset_event",
          type: "user.password.reset.success",
          createInstant: at,
          user: { id: "fa_user_789" },
        }),
        { hashUser },
      );

      expect(event?.type).toBe("provider_event");
      expect(event?.attributes["auth.journey.kind"]).toBe("reset");
      expect(event?.attributes["auth.outcome"]).toBe("success");
    }),
  );

  it.effect("skips malformed bodies, timestamps and identifiers", () =>
    Effect.gen(function* () {
      expect(yield* parseFusionAuthWebhook("nope", { hashUser })).toEqual([]);
      expect(
        yield* parseFusionAuthWebhook({ nope: true }, { hashUser }),
      ).toEqual([]);
      expect(
        yield* parseFusionAuthWebhook(
          envelope({ type: "user.login.success", createInstant: at }),
          { hashUser },
        ),
      ).toEqual([]);
      expect(
        yield* parseFusionAuthWebhook(
          envelope({ id: "", type: "user.login.success", createInstant: at }),
          { hashUser },
        ),
      ).toEqual([]);
      expect(
        yield* parseFusionAuthWebhook(
          envelope({
            id: "no_instant",
            type: "user.login.success",
          }),
          { hashUser },
        ),
      ).toEqual([]);
      expect(
        yield* parseFusionAuthWebhook(
          envelope({
            id: "infinite",
            type: "user.login.success",
            createInstant: Number.POSITIVE_INFINITY,
          }),
          { hashUser },
        ),
      ).toEqual([]);
    }),
  );
});

describe("verifyFusionAuthWebhook", () => {
  it.effect("fails closed without a configured secret or signing key", () =>
    Effect.gen(function* () {
      expect(
        yield* verifyFusionAuthWebhook(
          {
            headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "feed-secret" },
            body: "{}",
          },
          {},
        ),
      ).toBe(false);
      expect(
        yield* verifyFusionAuthWebhook(
          {
            headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "" },
            body: "{}",
          },
          { feedSecret: "" },
        ),
      ).toBe(false);
    }),
  );

  it.effect("compares the shared header in constant time", () =>
    Effect.gen(function* () {
      expect(
        yield* verifyFusionAuthWebhook(
          {
            headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "feed-secret" },
            body: "{}",
          },
          { feedSecret: "feed-secret" },
        ),
      ).toBe(true);
      expect(
        yield* verifyFusionAuthWebhook(
          {
            headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "wrong" },
            body: "{}",
          },
          { feedSecret: "feed-secret" },
        ),
      ).toBe(false);
      expect(
        yield* verifyFusionAuthWebhook(
          { headers: {}, body: "{}" },
          {
            feedSecret: "feed-secret",
          },
        ),
      ).toBe(false);
    }),
  );

  it.effect("accepts a correctly signed HS256 JWT", () =>
    Effect.gen(function* () {
      const body = JSON.stringify(loginSuccess);
      const token = yield* Effect.promise(() =>
        signJwt(body, "fusionauth-test-key"),
      );

      expect(
        yield* verifyFusionAuthWebhook(
          { headers: { [FUSIONAUTH_SIGNATURE_HEADER]: token }, body },
          { signingKey: "fusionauth-test-key" },
        ),
      ).toBe(true);
    }),
  );

  it.effect("rejects a tampered body and a token signed with another key", () =>
    Effect.gen(function* () {
      const body = JSON.stringify(loginSuccess);
      const token = yield* Effect.promise(() =>
        signJwt(body, "fusionauth-test-key"),
      );
      const tampered = body.replace("alice@example.com", "mallory@example.com");
      const wrongKeyToken = yield* Effect.promise(() =>
        signJwt(body, "another-key"),
      );

      expect(
        yield* verifyFusionAuthWebhook(
          { headers: { [FUSIONAUTH_SIGNATURE_HEADER]: token }, body: tampered },
          { signingKey: "fusionauth-test-key" },
        ),
      ).toBe(false);
      expect(
        yield* verifyFusionAuthWebhook(
          {
            headers: { [FUSIONAUTH_SIGNATURE_HEADER]: wrongKeyToken },
            body,
          },
          { signingKey: "fusionauth-test-key" },
        ),
      ).toBe(false);
    }),
  );

  it.effect("rejects a non-HS256 header and malformed tokens", () =>
    Effect.gen(function* () {
      const body = JSON.stringify(loginSuccess);
      const rs256 = yield* Effect.promise(() =>
        signJwt(body, "fusionauth-test-key", { alg: "RS256", typ: "JWT" }),
      );
      const hs256 = yield* Effect.promise(() =>
        signJwt(body, "fusionauth-test-key"),
      );
      const twoParts = hs256.split(".").slice(0, 2).join(".");

      expect(
        yield* verifyFusionAuthWebhook(
          { headers: { [FUSIONAUTH_SIGNATURE_HEADER]: rs256 }, body },
          { signingKey: "fusionauth-test-key" },
        ),
      ).toBe(false);
      expect(
        yield* verifyFusionAuthWebhook(
          { headers: { [FUSIONAUTH_SIGNATURE_HEADER]: twoParts }, body },
          { signingKey: "fusionauth-test-key" },
        ),
      ).toBe(false);
      expect(
        yield* verifyFusionAuthWebhook(
          { headers: {}, body },
          {
            signingKey: "fusionauth-test-key",
          },
        ),
      ).toBe(false);
    }),
  );

  it.effect("accepts the shared header when both settings are present", () =>
    Effect.gen(function* () {
      const body = JSON.stringify(loginSuccess);

      expect(
        yield* verifyFusionAuthWebhook(
          {
            headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "feed-secret" },
            body,
          },
          {
            feedSecret: "feed-secret",
            signingKey: "fusionauth-test-key",
          },
        ),
      ).toBe(true);
    }),
  );
});

describe("classifyFusionAuthType", () => {
  it("maps neutral types and carries the vendor failure code", () => {
    expect(classifyFusionAuthType("login_failure", hintEvent)).toEqual({
      outcome: "failed",
      errorCode: "invalid_password",
    });
    expect(
      classifyFusionAuthType("login_success", {
        ...hintEvent,
        type: "login_success",
        attributes: {},
      }),
    ).toEqual({ outcome: "success" });
    expect(
      classifyFusionAuthType("provider_event", {
        ...hintEvent,
        type: "provider_event",
        attributes: {},
      }),
    ).toEqual({});
  });
});

describe("fusionauth adapter", () => {
  it.effect("passes provider conformance with the shared header", () =>
    Effect.gen(function* () {
      const report = yield* runProviderConformance(fusionAuthAdapter, {
        settings: { feedSecret: "feed-secret" },
        valid: [
          {
            request: {
              headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "feed-secret" },
              body: JSON.stringify(loginSuccess),
            },
            body: loginSuccess,
          },
          {
            request: {
              headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "feed-secret" },
              body: JSON.stringify(loginFailure),
            },
            body: loginFailure,
          },
          {
            request: {
              headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "feed-secret" },
              body: JSON.stringify(registrationCreate),
            },
            body: registrationCreate,
          },
          {
            request: {
              headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "feed-secret" },
              body: JSON.stringify(registrationComplete),
            },
            body: registrationComplete,
          },
        ],
        invalid: [
          {
            headers: { [FUSIONAUTH_FEED_SECRET_HEADER]: "wrong" },
            body: JSON.stringify(loginSuccess),
          },
          { headers: {}, body: JSON.stringify(loginSuccess) },
        ],
        classify: [
          {
            event: hintEvent,
            outcome: "failed",
            errorCode: "invalid_password",
          },
          {
            event: {
              ...hintEvent,
              id: "fusionauth_success",
              type: "login_success",
              attributes: {},
            },
            outcome: "success",
          },
        ],
        pii: [
          "alice@example.com",
          "bob@example.com",
          "fa_user_123",
          "fa_user_456",
          "203.0.113.7",
          "Mozilla/5.0 (Macintosh)",
        ],
        exact: [
          {
            ...hintEvent,
            traceId: parseTraceId("ab".repeat(16)),
          },
        ],
        hints: [hintEvent],
      });

      expect(report.failures).toEqual([]);
    }),
  );
});
