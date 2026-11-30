import type { FeedRequest } from "@auththread/adapter-kit";
import { runProviderConformance } from "@auththread/adapter-kit";
import { type ProviderEvent, parseTraceId } from "@auththread/schema";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";
import {
  classifyWorkOsType,
  parseWorkOsWebhook,
  verifyWorkOsWebhook,
  WORKOS_FEED_PATH,
  workosAdapter,
  workosBrowser,
} from "./index.ts";

const SECRET = "whsec_workos_test_secret";
const ENCODER = new TextEncoder();
const TRACE = "a1".repeat(16);

const hashUser = (value: string) => `u_${value.length}`;

/** WebCrypto-backed signer, deliberately independent of adapter-kit. */
const sign = async (secret: string, message: string): Promise<string> => {
  const bufferOf = (bytes: Uint8Array): ArrayBuffer => {
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  };
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    bufferOf(ENCODER.encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    bufferOf(ENCODER.encode(message)),
  );
  return Array.from(new Uint8Array(mac), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
};

interface SignedRequest {
  readonly request: FeedRequest;
  readonly signedAtMs: number;
}

interface SignOptions {
  readonly timestampMs?: number;
  readonly bodyOverride?: string;
  readonly headerName?: string;
  readonly secret?: string;
}

const signedRequest = (
  body: string,
  options: SignOptions = {},
): Effect.Effect<SignedRequest> =>
  Effect.gen(function* () {
    const signedAtMs = options.timestampMs ?? Date.now();
    const timestamp = String(signedAtMs);
    const signature = yield* Effect.promise(() =>
      sign(options.secret ?? SECRET, `${timestamp}.${body}`),
    );
    return {
      signedAtMs,
      request: {
        headers: {
          [options.headerName ?? "WorkOS-Signature"]:
            `t=${timestamp}, v1=${signature}`,
        },
        body: options.bodyOverride ?? body,
      },
    };
  });

interface EnvelopeOptions {
  readonly event?: string;
  readonly id?: string;
  readonly data?: Record<string, unknown>;
  readonly created_at?: string;
  readonly context?: { readonly client_id?: string | null };
}

const envelope = (options: EnvelopeOptions = {}) => ({
  event: options.event ?? "authentication.password_succeeded",
  id: options.id ?? "evt_1",
  data: options.data ?? {
    type: "password",
    status: "succeeded",
    user_id: "user_workos_1",
    email: "alice@example.com",
    ip_address: "203.0.113.7",
    user_agent: "Mozilla/5.0",
  },
  created_at: options.created_at ?? "2026-11-26T10:00:00.000Z",
  ...(options.context === undefined
    ? { context: { client_id: "client_abc" } }
    : { context: options.context }),
});

const hintEvent = (over: Partial<ProviderEvent> = {}): ProviderEvent => ({
  id: "workos_hint",
  provider: "workos",
  tenant: "acme",
  type: "login_failure",
  atMs: 1,
  hints: { userHash: "u_9" },
  attributes: {},
  ...over,
});

describe("verifyWorkOsWebhook", () => {
  it.effect("accepts a fresh signature and tolerates header case", () =>
    Effect.gen(function* () {
      const now = Date.now();
      yield* TestClock.setTime(now);
      const body = JSON.stringify(envelope());

      for (const headerName of [
        "WorkOS-Signature",
        "workos-signature",
        "WORKOS-SIGNATURE",
      ]) {
        const { request } = yield* signedRequest(body, {
          timestampMs: now,
          headerName,
        });
        expect(
          yield* verifyWorkOsWebhook(request, { feedSecret: SECRET }),
        ).toBe(true);
      }
    }),
  );

  it.effect("fails closed without a secret or a usable header", () =>
    Effect.gen(function* () {
      const now = Date.now();
      yield* TestClock.setTime(now);
      const body = JSON.stringify(envelope());
      const { request } = yield* signedRequest(body, { timestampMs: now });

      expect(yield* verifyWorkOsWebhook(request, {})).toBe(false);
      expect(yield* verifyWorkOsWebhook(request, { feedSecret: "" })).toBe(
        false,
      );
      expect(
        yield* verifyWorkOsWebhook(
          { headers: {}, body },
          { feedSecret: SECRET },
        ),
      ).toBe(false);
      expect(
        yield* verifyWorkOsWebhook(
          { headers: { "workos-signature": "garbage" }, body },
          { feedSecret: SECRET },
        ),
      ).toBe(false);
      expect(
        yield* verifyWorkOsWebhook(
          { headers: { "workos-signature": "t=abc, v1=00" }, body },
          { feedSecret: SECRET },
        ),
      ).toBe(false);
    }),
  );

  it.effect("rejects a changed body and a wrong secret", () =>
    Effect.gen(function* () {
      const now = Date.now();
      yield* TestClock.setTime(now);
      const body = JSON.stringify(envelope());

      const changed = yield* signedRequest(body, {
        timestampMs: now,
        bodyOverride: `${body} `,
      });
      expect(
        yield* verifyWorkOsWebhook(changed.request, { feedSecret: SECRET }),
      ).toBe(false);

      const wrongSecret = yield* signedRequest(body, {
        timestampMs: now,
        secret: "not-the-endpoint-secret",
      });
      expect(
        yield* verifyWorkOsWebhook(wrongSecret.request, {
          feedSecret: SECRET,
        }),
      ).toBe(false);
    }),
  );

  it.effect("rejects a stale timestamp and accepts any matching v1", () =>
    Effect.gen(function* () {
      const now = Date.now();
      yield* TestClock.setTime(now);
      const body = JSON.stringify(envelope());

      const stale = yield* signedRequest(body, {
        timestampMs: now - 180_001,
      });
      expect(
        yield* verifyWorkOsWebhook(stale.request, { feedSecret: SECRET }),
      ).toBe(false);

      const timestamp = String(now);
      const wrong = yield* Effect.promise(() =>
        sign("another-secret", `${timestamp}.${body}`),
      );
      const right = yield* Effect.promise(() =>
        sign(SECRET, `${timestamp}.${body}`),
      );
      expect(
        yield* verifyWorkOsWebhook(
          {
            headers: {
              "workos-signature": `t=${timestamp}, v1=${wrong}, v1=${right}`,
            },
            body,
          },
          { feedSecret: SECRET },
        ),
      ).toBe(true);
    }),
  );
});

describe("parseWorkOsWebhook", () => {
  it.effect("maps every AuthKit method to a neutral method", () =>
    Effect.gen(function* () {
      const methods = [
        ["password", "password"],
        ["oauth", "social"],
        ["sso", "enterprise_sso"],
        ["magic_auth", "passwordless"],
        ["email_verification", "passwordless"],
        ["mfa", "mfa"],
        ["passkey", "passkey"],
      ] as const;

      for (const [vendor, neutral] of methods) {
        const [event] = yield* parseWorkOsWebhook(
          envelope({
            data: { type: vendor, status: "succeeded", user_id: "user_1" },
          }),
          { hashUser },
        );
        expect(event?.attributes["auth.method"]).toBe(neutral);
        expect(event?.attributes["auth.method.vendor_name"]).toBe(vendor);
        expect(event?.type).toBe("provider_event");
      }
    }),
  );

  it.effect("keeps the vendor error code on a failure", () =>
    Effect.gen(function* () {
      const [event] = yield* parseWorkOsWebhook(
        envelope({
          event: "authentication.password_failed",
          data: {
            type: "password",
            status: "failed",
            user_id: "user_1",
            error: {
              code: "invalid_credentials",
              message: "Wrong email or password",
            },
          },
        }),
        { hashUser },
      );

      expect(event).toMatchObject({
        id: "workos_evt_1",
        provider: "workos",
        type: "login_failure",
        atMs: Date.parse("2026-11-26T10:00:00.000Z"),
        hints: { userHash: "u_6", clientId: "client_abc" },
        attributes: {
          "auth.provider": "workos",
          "auth.client_id": "client_abc",
          "auth.method": "password",
          "auth.method.vendor_name": "password",
          "auth.user.hash": "u_6",
          "auth.error.vendor_code": "invalid_credentials",
          "auth.error.source": "provider",
        },
      });
      expect(event?.attributes["auth.error.source"]).toBe("provider");
    }),
  );

  it.effect("marks user.created as a signup and hashes its id", () =>
    Effect.gen(function* () {
      const [event] = yield* parseWorkOsWebhook(
        envelope({
          event: "user.created",
          data: {
            object: "user",
            id: "user_signup_1",
            email: "bob@example.com",
          },
        }),
        { hashUser },
      );

      expect(event?.type).toBe("signup_success");
      expect(event?.attributes["auth.journey.kind"]).toBe("signup");
      expect(event?.hints.userHash).toBe(hashUser("user_signup_1"));
      expect(event?.attributes["auth.user.hash"]).toBe(
        hashUser("user_signup_1"),
      );
    }),
  );

  it.effect("marks password_reset.succeeded as a reset", () =>
    Effect.gen(function* () {
      const [event] = yield* parseWorkOsWebhook(
        envelope({
          event: "password_reset.succeeded",
          data: { type: "password", status: "succeeded", user_id: "user_1" },
        }),
        { hashUser },
      );

      expect(event?.type).toBe("provider_event");
      expect(event?.attributes["auth.journey.kind"]).toBe("reset");
      expect(event?.attributes["auth.outcome"]).toBe("success");
    }),
  );

  it.effect("maps session events", () =>
    Effect.gen(function* () {
      const [created] = yield* parseWorkOsWebhook(
        envelope({
          event: "session.created",
          data: {
            object: "session",
            id: "session_1",
            user_id: "user_1",
            created_at: "2026-11-26T10:00:00.000Z",
          },
        }),
        { hashUser },
      );
      const [revoked] = yield* parseWorkOsWebhook(
        envelope({
          event: "session.revoked",
          data: { object: "session", id: "session_1", user_id: "user_1" },
        }),
        { hashUser },
      );

      expect(created?.type).toBe("login_success");
      expect(revoked?.type).toBe("logout_success");
    }),
  );

  it.effect("accepts null optional fields", () =>
    Effect.gen(function* () {
      const [event] = yield* parseWorkOsWebhook(
        envelope({
          event: "session.created",
          data: {
            object: "session",
            id: "session_1",
            user_id: null,
            email: null,
            ip_address: null,
            user_agent: null,
          },
          context: { client_id: null },
        }),
        { hashUser },
      );

      expect(event?.type).toBe("login_success");
      expect(event?.hints.userHash).toBeUndefined();
      expect(event?.hints.clientId).toBeUndefined();
    }),
  );

  it.effect("skips malformed payloads instead of throwing", () =>
    Effect.gen(function* () {
      expect(yield* parseWorkOsWebhook("nope", { hashUser })).toEqual([]);
      expect(yield* parseWorkOsWebhook({}, { hashUser })).toEqual([]);
      expect(
        yield* parseWorkOsWebhook(envelope({ id: "" }), { hashUser }),
      ).toEqual([]);
      expect(
        yield* parseWorkOsWebhook(envelope({ created_at: "not a date" }), {
          hashUser,
        }),
      ).toEqual([]);
    }),
  );

  it.effect("never keeps email, IP, user agent or the raw user id", () =>
    Effect.gen(function* () {
      const [event] = yield* parseWorkOsWebhook(envelope(), { hashUser });
      const serialised = JSON.stringify(event);

      expect(serialised).not.toContain("alice@example.com");
      expect(serialised).not.toContain("203.0.113.7");
      expect(serialised).not.toContain("Mozilla/5.0");
      expect(serialised).not.toContain("user_workos_1");
      expect(serialised).toContain(hashUser("user_workos_1"));
    }),
  );
});

describe("classifyWorkOsType", () => {
  it("carries the WorkOS error code on a failure", () => {
    expect(
      classifyWorkOsType(
        "login_failure",
        hintEvent({
          attributes: { "auth.error.vendor_code": "invalid_credentials" },
        }),
      ),
    ).toEqual({ outcome: "failed", errorCode: "invalid_credentials" });
    expect(classifyWorkOsType("login_success", hintEvent())).toEqual({
      outcome: "success",
    });
  });
});

describe("workos adapter", () => {
  it("declares the browser and event-feed capabilities", () => {
    expect(workosAdapter.id).toBe("workos");
    expect(workosAdapter.capabilities).toEqual(["browser", "event-feed"]);
    expect(workosAdapter.feeds?.map((feed) => feed.path)).toEqual([
      WORKOS_FEED_PATH,
    ]);
  });

  it("adds no authorize params, because the state round trip carries the trace", () => {
    expect(workosBrowser.authorizeParams(parseTraceId(TRACE))).toEqual({});
    expect(workosAdapter.authorizeParams(parseTraceId(TRACE))).toEqual({});
  });

  it("correlates exactly when an event carries a trace ID", () => {
    const traceId = parseTraceId(TRACE);
    expect(workosAdapter.correlate(hintEvent({ traceId }), {})).toEqual({
      kind: "exact",
      traceId,
    });
    expect(workosAdapter.correlate(hintEvent(), {})).toEqual({
      kind: "hints",
      hints: { userHash: "u_9" },
    });
  });

  it.effect("passes provider conformance", () =>
    Effect.gen(function* () {
      const signedAtMs = Date.now();
      yield* TestClock.setTime(signedAtMs);

      const succeeded = envelope({
        id: "evt_success",
        event: "authentication.password_succeeded",
      });
      const failed = envelope({
        id: "evt_failure",
        event: "authentication.password_failed",
        data: {
          type: "password",
          status: "failed",
          user_id: "user_workos_1",
          email: "alice@example.com",
          ip_address: "203.0.113.7",
          user_agent: "Mozilla/5.0",
          error: {
            code: "invalid_credentials",
            message: "Wrong email or password",
          },
        },
      });
      const session = envelope({
        id: "evt_session",
        event: "session.created",
        data: {
          object: "session",
          id: "session_1",
          user_id: "user_workos_1",
          created_at: "2026-11-26T10:00:00.000Z",
        },
      });

      const bodies = [succeeded, failed, session];
      const signed = yield* Effect.forEach(bodies, (payload) =>
        signedRequest(JSON.stringify(payload), {
          timestampMs: signedAtMs,
        }).pipe(
          Effect.map((entry) => ({ request: entry.request, body: payload })),
        ),
      );

      const wrongSignature = yield* signedRequest(JSON.stringify(succeeded), {
        timestampMs: signedAtMs,
        secret: "another-secret",
      });
      const changedBody = yield* signedRequest(JSON.stringify(succeeded), {
        timestampMs: signedAtMs,
        bodyOverride: JSON.stringify({
          ...succeeded,
          id: "evt_changed",
        }),
      });
      const stale = yield* signedRequest(JSON.stringify(succeeded), {
        timestampMs: signedAtMs - 200_000,
      });

      const hintFixture = hintEvent();

      const report = yield* runProviderConformance(workosAdapter, {
        settings: { feedSecret: SECRET },
        valid: signed,
        invalid: [
          wrongSignature.request,
          changedBody.request,
          stale.request,
          { headers: {}, body: JSON.stringify(succeeded) },
        ],
        classify: [
          {
            event: hintEvent({
              attributes: { "auth.error.vendor_code": "invalid_credentials" },
            }),
            outcome: "failed",
            errorCode: "invalid_credentials",
          },
          {
            event: hintEvent({ type: "login_success", attributes: {} }),
            outcome: "success",
          },
        ],
        pii: ["alice@example.com", "user_workos_1"],
        exact: [
          hintEvent({
            traceId: parseTraceId("ab".repeat(16)),
          }),
        ],
        hints: [hintFixture],
      });

      expect(report.failures).toEqual([]);
    }),
  );
});
