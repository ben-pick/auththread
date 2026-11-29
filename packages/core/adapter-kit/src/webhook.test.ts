import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import type { FeedRequest } from "./provider.ts";
import { verifyStandardWebhook } from "./webhook.ts";

/**
 * A hardcoded vector generated with HMAC-SHA256 over the signed content. The
 * secret encodes a descriptive phrase, so no live credential lives in the test.
 */
const SECRET = "whsec_YXV0aHRocmVhZC1zdGFuZGFyZC13ZWJob29rcy10ZXN0";
const BODY = '{"event_type":"ping","data":{"success":true}}';
const SIGNATURE = "v1,7xlrALyRXUL3OsA+taOYp4Q9RreeLr1KOQ15nVWLTJg=";
const TIMESTAMP = "1731705121";
const MESSAGE_ID = "msg_auththread_test";

const request = (over: Partial<FeedRequest> = {}): FeedRequest => ({
  headers: {
    "webhook-id": MESSAGE_ID,
    "webhook-timestamp": TIMESTAMP,
    "webhook-signature": SIGNATURE,
  },
  body: BODY,
  ...over,
});

describe("verifyStandardWebhook", () => {
  it.effect("accepts a hardcoded Standard Webhooks vector", () =>
    Effect.gen(function* () {
      expect(
        yield* verifyStandardWebhook(request(), SECRET, { toleranceMs: 0 }),
      ).toBe(true);
    }),
  );

  it.effect("accepts the svix- header aliases", () =>
    Effect.gen(function* () {
      expect(
        yield* verifyStandardWebhook(
          request({
            headers: {
              "svix-id": MESSAGE_ID,
              "svix-timestamp": TIMESTAMP,
              "svix-signature": SIGNATURE,
            },
          }),
          SECRET,
          { toleranceMs: 0 },
        ),
      ).toBe(true);
    }),
  );

  it.effect("rejects a changed body", () =>
    Effect.gen(function* () {
      expect(
        yield* verifyStandardWebhook(
          request({ body: '{"event_type":"ping","data":{"success":false}}' }),
          SECRET,
          { toleranceMs: 0 },
        ),
      ).toBe(false);
    }),
  );

  it.effect("fails closed without a secret or with a malformed one", () =>
    Effect.gen(function* () {
      expect(
        yield* verifyStandardWebhook(request(), undefined, { toleranceMs: 0 }),
      ).toBe(false);
      expect(
        yield* verifyStandardWebhook(request(), "whsec_", { toleranceMs: 0 }),
      ).toBe(false);
      expect(
        yield* verifyStandardWebhook(request(), "not a secret", {
          toleranceMs: 0,
        }),
      ).toBe(false);
    }),
  );

  it.effect("rejects a timestamp outside the tolerance", () =>
    Effect.gen(function* () {
      const signedAtMs = Number(TIMESTAMP) * 1000;
      expect(
        yield* verifyStandardWebhook(request(), SECRET, {
          toleranceMs: 300_000,
          now: Effect.succeed(signedAtMs + 300_001),
        }),
      ).toBe(false);
      expect(
        yield* verifyStandardWebhook(request(), SECRET, {
          toleranceMs: 300_000,
          now: Effect.succeed(signedAtMs + 299_999),
        }),
      ).toBe(true);
    }),
  );
});
