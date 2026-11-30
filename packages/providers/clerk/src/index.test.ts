import type { FeedRequest } from "@auththread/adapter-kit";
import { runProviderConformance } from "@auththread/adapter-kit";
import { type ProviderEvent, parseTraceId } from "@auththread/schema";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";
import {
  CLERK_FEED_PATH,
  classifyClerkType,
  clerkAdapter,
  parseClerkWebhook,
  verifyClerkWebhook,
} from "./index.ts";

const SECRET_TEXT = "clerk-test-secret";
const SECRET = `whsec_${btoa(SECRET_TEXT)}`;
const encoder = new TextEncoder();
const STALE_SKEW_SECONDS = 6 * 60;

const hashUser = (value: string) => `u_${value.length}`;

const sessionCreated = (over: Record<string, unknown> = {}) => ({
  object: "event",
  type: "session.created",
  timestamp: 1_763_000_000_000,
  instance_id: "ins_clerk",
  data: {
    id: "sess_2session",
    object: "session",
    user_id: "user_2session",
    client_id: "client_web",
    created_at: 1_763_000_000_000,
    ...over,
  },
});

const userCreated = (over: Record<string, unknown> = {}) => ({
  object: "event",
  type: "user.created",
  timestamp: 1_763_000_010_000,
  instance_id: "ins_clerk",
  data: {
    id: "user_2signup",
    object: "user",
    created_at: 1_763_000_010_000,
    email_addresses: [{ email_address: "alice@example.com" }],
    first_name: "Alice",
    last_name: "Example",
    username: "alice",
    ...over,
  },
});

/** An independent Standard Webhooks signer, not adapter-kit's implementation. */
const base64Of = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes));

const hmacBase64 = async (message: string): Promise<string> => {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(SECRET_TEXT),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(message),
  );
  return base64Of(new Uint8Array(signature));
};

let messageCounter = 0;

const signedRequest = (
  payload: unknown,
  options: {
    readonly nowMs: number;
    readonly body?: string;
    readonly skewSeconds?: number;
  },
): Effect.Effect<FeedRequest> =>
  Effect.promise(async () => {
    const rawBody = options.body ?? JSON.stringify(payload);
    const timestamp =
      Math.floor(options.nowMs / 1000) + (options.skewSeconds ?? 0);
    messageCounter += 1;
    const id = `msg_clerk_${messageCounter}`;
    const signature = await hmacBase64(`${id}.${timestamp}.${rawBody}`);

    return {
      headers: {
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": `v1,${signature}`,
      },
      body: rawBody,
    };
  });

const eventOf = (
  type: string,
  over: Partial<ProviderEvent> = {},
): ProviderEvent => ({
  id: `clerk_${type}`,
  provider: "clerk",
  tenant: "acme",
  type,
  atMs: 1,
  hints: {},
  attributes: {},
  ...over,
});

describe("parseClerkWebhook", () => {
  it.effect("turns session.created into a login success", () =>
    Effect.gen(function* () {
      const [event] = yield* parseClerkWebhook(sessionCreated(), { hashUser });

      expect(event).toMatchObject({
        id: "clerk_session.created_u_13_1763000000000",
        provider: "clerk",
        type: "login_success",
        atMs: 1_763_000_000_000,
        hints: {
          userHash: "u_13",
        },
        attributes: {
          "auth.provider": "clerk",
          "auth.user.hash": "u_13",
        },
      });
      expect(event?.attributes["auth.journey.kind"]).toBeUndefined();
    }),
  );

  it.effect("turns user.created into a signup journey", () =>
    Effect.gen(function* () {
      const [event] = yield* parseClerkWebhook(userCreated(), { hashUser });

      expect(event?.id).toBe("clerk_user.created_u_12_1763000010000");
      expect(event?.type).toBe("signup_success");
      expect(event?.hints.userHash).toBe("u_12");
      expect(event?.attributes["auth.user.hash"]).toBe("u_12");
      expect(event?.attributes["auth.journey.kind"]).toBe("signup");
    }),
  );

  it.effect("uses the Svix message id so two updates do not collide", () =>
    Effect.gen(function* () {
      const updated = (updatedAt: number) => ({
        object: "event",
        type: "user.updated",
        timestamp: updatedAt,
        data: {
          id: "user_2signup",
          object: "user",
          created_at: 1,
          updated_at: updatedAt,
        },
      });
      const parse = (updatedAt: number, id: string) =>
        parseClerkWebhook(updated(updatedAt), {
          hashUser,
          request: { headers: { "svix-id": id }, body: "" },
        });

      const [first] = yield* parse(1, "msg_1");
      const [second] = yield* parse(2, "msg_2");
      const [retry] = yield* parse(1, "msg_1");

      expect(first?.id).toBe("clerk_user.updated_msg_1");
      expect(second?.id).toBe("clerk_user.updated_msg_2");
      expect(retry?.id).toBe(first?.id);

      const [both] = yield* parseClerkWebhook(updated(3), {
        hashUser,
        request: {
          headers: { "svix-id": "msg_svix", "webhook-id": "msg_webhook" },
          body: "",
        },
      });
      expect(both?.id).toBe("clerk_user.updated_msg_webhook");
    }),
  );

  it.effect("keeps fallback ids distinct per entity", () =>
    Effect.gen(function* () {
      const updated = (id: string) => ({
        object: "event",
        type: "user.updated",
        timestamp: 1,
        data: { id, object: "user", created_at: 1, updated_at: 1 },
      });

      const [left] = yield* parseClerkWebhook(updated("user_a"), { hashUser });
      const [right] = yield* parseClerkWebhook(updated("user_bb"), {
        hashUser,
      });

      expect(left?.id).toBe("clerk_user.updated_u_6_1");
      expect(right?.id).toBe("clerk_user.updated_u_7_1");
    }),
  );

  it.effect("prefers updated_at over the envelope timestamp", () =>
    Effect.gen(function* () {
      const updated = (updatedAt: number) => ({
        object: "event",
        type: "user.updated",
        timestamp: 5,
        data: {
          id: "user_a",
          object: "user",
          created_at: 1,
          updated_at: updatedAt,
        },
      });

      const [first] = yield* parseClerkWebhook(updated(1), { hashUser });
      const [second] = yield* parseClerkWebhook(updated(2), { hashUser });

      expect(first?.id).toBe("clerk_user.updated_u_6_1");
      expect(second?.id).toBe("clerk_user.updated_u_6_2");
    }),
  );

  it.effect("maps the logout session events without an outcome", () =>
    Effect.gen(function* () {
      for (const type of [
        "session.ended",
        "session.removed",
        "session.revoked",
      ]) {
        const [event] = yield* parseClerkWebhook(
          { ...sessionCreated(), type },
          { hashUser },
        );
        expect(event?.type).toBe("logout_success");
        expect(classifyClerkType("logout_success")).toEqual({});
      }
    }),
  );

  it.effect("falls back to data.created_at when the envelope has no time", () =>
    Effect.gen(function* () {
      const [event] = yield* parseClerkWebhook(
        { object: "event", type: "session.ended", data: sessionCreated().data },
        { hashUser },
      );
      expect(event?.atMs).toBe(1_763_000_000_000);
      expect(event?.type).toBe("logout_success");
    }),
  );

  it.effect("ignores unknown event types", () =>
    Effect.gen(function* () {
      const [event] = yield* parseClerkWebhook(
        { ...sessionCreated(), type: "organization.created" },
        { hashUser },
      );
      expect(event?.type).toBe("provider_event");
    }),
  );

  it.effect("yields no events for malformed shapes", () =>
    Effect.gen(function* () {
      const shapes: readonly unknown[] = [
        "not json",
        null,
        [],
        { type: "session.created" },
        {
          object: "not_an_event",
          type: "session.created",
          timestamp: 1,
          data: { id: "sess" },
        },
        { object: "event", timestamp: 1, data: { id: "sess" } },
        { object: "event", type: "session.created", data: { id: "sess" } },
        {
          object: "event",
          type: "session.created",
          timestamp: 1,
          data: { user_id: "u" },
        },
        {
          object: "event",
          type: "session.created",
          timestamp: "1",
          data: { id: "sess" },
        },
      ];

      for (const shape of shapes) {
        expect(yield* parseClerkWebhook(shape, { hashUser })).toEqual([]);
      }
    }),
  );

  it.effect("never keeps an email, name or raw user id", () =>
    Effect.gen(function* () {
      const [event] = yield* parseClerkWebhook(
        {
          ...sessionCreated(),
          data: {
            ...sessionCreated().data,
            email_address: "alice@example.com",
            first_name: "Alice",
          },
        },
        { hashUser },
      );
      const serialised = JSON.stringify(event);

      expect(serialised).not.toContain("alice@example.com");
      expect(serialised).not.toContain("Alice");
      expect(serialised).not.toContain("user_2session");
      expect(serialised).not.toContain("client_web");

      const [signup] = yield* parseClerkWebhook(userCreated(), { hashUser });
      const signupSerialised = JSON.stringify(signup);
      expect(signupSerialised).not.toContain("alice@example.com");
      expect(signupSerialised).not.toContain("Alice");
      expect(signupSerialised).not.toContain("user_2signup");
    }),
  );
});

describe("verifyClerkWebhook", () => {
  it.effect("accepts a signed request and rejects every failure mode", () =>
    Effect.gen(function* () {
      const nowMs = Date.now();
      yield* TestClock.setTime(nowMs);

      const body = sessionCreated();
      const valid = yield* signedRequest(body, { nowMs });
      expect(yield* verifyClerkWebhook(valid, { feedSecret: SECRET })).toBe(
        true,
      );

      const wrongSignature = yield* signedRequest(body, { nowMs });
      expect(
        yield* verifyClerkWebhook(
          {
            ...wrongSignature,
            headers: {
              ...wrongSignature.headers,
              "webhook-signature": "v1,AAAA",
            },
          },
          { feedSecret: SECRET },
        ),
      ).toBe(false);

      const tampered = yield* signedRequest(body, { nowMs });
      expect(
        yield* verifyClerkWebhook(
          { ...tampered, body: JSON.stringify({ ...body, timestamp: 2 }) },
          { feedSecret: SECRET },
        ),
      ).toBe(false);

      const missingSignature = yield* signedRequest(body, { nowMs });
      expect(
        yield* verifyClerkWebhook(
          {
            ...missingSignature,
            headers: {
              ...missingSignature.headers,
              "webhook-signature": undefined,
            },
          },
          { feedSecret: SECRET },
        ),
      ).toBe(false);

      const stale = yield* signedRequest(body, {
        nowMs,
        skewSeconds: -STALE_SKEW_SECONDS,
      });
      expect(yield* verifyClerkWebhook(stale, { feedSecret: SECRET })).toBe(
        false,
      );

      expect(yield* verifyClerkWebhook(valid, {})).toBe(false);
    }),
  );
});

describe("classifyClerkType", () => {
  it("maps neutral types and ignores unknown ones", () => {
    expect(classifyClerkType("login_success")).toEqual({ outcome: "success" });
    expect(classifyClerkType("login_failure")).toEqual({ outcome: "failed" });
    expect(classifyClerkType("signup_success")).toEqual({ outcome: "success" });
    expect(classifyClerkType("logout_success")).toEqual({});
    expect(classifyClerkType("session.created")).toEqual({
      outcome: "success",
    });
    expect(classifyClerkType("organization.created")).toEqual({});
  });
});

describe("clerk adapter", () => {
  it("declares browser and event-feed support", () => {
    expect(clerkAdapter.id).toBe("clerk");
    expect(clerkAdapter.capabilities).toEqual(["browser", "event-feed"]);
    expect(clerkAdapter.feeds?.map((feed) => feed.path)).toEqual([
      CLERK_FEED_PATH,
    ]);
  });

  it("correlates exactly when the event carries a trace ID", () => {
    const traceId = parseTraceId("ab".repeat(16));
    expect(
      clerkAdapter.correlate({ ...eventOf("login_success"), traceId }, {}),
    ).toEqual({ kind: "exact", traceId });
  });

  it.effect("passes provider conformance", () =>
    Effect.gen(function* () {
      const nowMs = Date.now();
      yield* TestClock.setTime(nowMs);

      const sessionBody = sessionCreated();
      const signupBody = userCreated();

      const validSession = yield* signedRequest(sessionBody, { nowMs });
      const validSignup = yield* signedRequest(signupBody, { nowMs });

      const wrongSignature = yield* signedRequest(sessionBody, { nowMs });
      const tampered = yield* signedRequest(sessionBody, { nowMs });
      const missingSignature = yield* signedRequest(sessionBody, { nowMs });
      const stale = yield* signedRequest(sessionBody, {
        nowMs,
        skewSeconds: -STALE_SKEW_SECONDS,
      });

      const report = yield* runProviderConformance(clerkAdapter, {
        settings: { feedSecret: SECRET },
        valid: [
          { request: validSession, body: sessionBody },
          { request: validSignup, body: signupBody },
        ],
        invalid: [
          {
            ...wrongSignature,
            headers: {
              ...wrongSignature.headers,
              "webhook-signature": "v1,AAAA",
            },
          },
          { ...tampered, body: JSON.stringify(signupBody) },
          {
            ...missingSignature,
            headers: {
              ...missingSignature.headers,
              "webhook-signature": undefined,
            },
          },
          stale,
        ],
        pii: [
          "alice@example.com",
          "user_2session",
          "user_2signup",
          "client_web",
        ],
        exact: [
          eventOf("login_success", {
            traceId: parseTraceId("ab".repeat(16)),
          }),
        ],
        hints: [eventOf("login_success", { hints: { userHash: "u_9" } })],
        classify: [
          { event: eventOf("login_success"), outcome: "success" },
          { event: eventOf("login_failure"), outcome: "failed" },
          { event: eventOf("signup_success"), outcome: "success" },
          { event: eventOf("logout_success") },
        ],
      });

      expect(report.failures).toEqual([]);
      expect(report.ok).toBe(true);
    }),
  );
});
