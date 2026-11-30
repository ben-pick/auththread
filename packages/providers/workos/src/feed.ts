import type {
  Feed,
  FeedError,
  FeedRequest,
  ParseContext,
} from "@auththread/adapter-kit";
import { hmacSha256Hex, timingSafeEqual } from "@auththread/adapter-kit";
import {
  type AuthMethod,
  type Outcome,
  outcomeOfProviderEvent,
  type ProviderEvent,
} from "@auththread/schema";
import { Clock, Effect, Option, Schema } from "effect";

export const WorkOsFeedSettingsSchema = Schema.Struct({
  feedSecret: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
});

export type WorkOsFeedSettings = Schema.Schema.Type<
  typeof WorkOsFeedSettingsSchema
>;

export const WORKOS_FEED_PATH = "/webhook";

const SIGNATURE_HEADER = "workos-signature";
const SIGNATURE_TOLERANCE_MS = 180 * 1000;

const encoder = new TextEncoder();

/** Header names arrive in any case; the stitcher lowercases them, tests may not. */
const headerOf = (request: FeedRequest, name: string): string | undefined => {
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
};

interface ParsedSignature {
  readonly timestamp?: string;
  readonly signatures: readonly string[];
}

const parseSignatureHeader = (value: string): ParsedSignature => {
  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const raw of value.split(",")) {
    const entry = raw.trim();
    const separator = entry.indexOf("=");
    if (separator === -1) continue;
    const key = entry.slice(0, separator).trim();
    const candidate = entry.slice(separator + 1).trim();
    if (key === "t") {
      timestamp = candidate;
    } else if (key === "v1" && candidate.length > 0) {
      signatures.push(candidate.toLowerCase());
    }
  }
  return {
    ...(timestamp === undefined ? {} : { timestamp }),
    signatures,
  };
};

/**
 * WorkOS signs `${t}.${rawBody}` with HMAC-SHA256 and sends
 * `WorkOS-Signature: t=<unix_ms>, v1=<hex>`.
 */
export const verifyWorkOsWebhook = (
  request: FeedRequest,
  settings: WorkOsFeedSettings,
): Effect.Effect<boolean, FeedError> =>
  Effect.gen(function* () {
    const decoded = Schema.decodeUnknownOption(WorkOsFeedSettingsSchema)(
      settings,
    );
    if (Option.isNone(decoded)) return false;
    const secret = decoded.value.feedSecret;
    if (secret === undefined || secret.length === 0) return false;

    const raw = headerOf(request, SIGNATURE_HEADER);
    if (raw === undefined) return false;

    const { timestamp, signatures } = parseSignatureHeader(raw);
    if (timestamp === undefined || signatures.length === 0) return false;

    const signedAtMs = Option.getOrUndefined(
      Schema.decodeUnknownOption(Schema.FiniteFromString)(timestamp),
    );
    if (
      signedAtMs === undefined ||
      !Number.isSafeInteger(signedAtMs) ||
      signedAtMs < 0
    )
      return false;

    const nowMs = yield* Clock.currentTimeMillis;
    if (Math.abs(nowMs - signedAtMs) > SIGNATURE_TOLERANCE_MS) return false;

    const expected = encoder.encode(
      yield* hmacSha256Hex(secret, `${timestamp}.${request.body}`),
    );
    for (const signature of signatures) {
      if (timingSafeEqual(encoder.encode(signature), expected)) return true;
    }
    return false;
  });

const nullableString = Schema.NullOr(Schema.String);

const EnvelopeSchema = Schema.Struct({
  event: Schema.String,
  id: Schema.optionalKey(nullableString),
  data: Schema.optionalKey(Schema.Unknown),
  created_at: Schema.DateFromString,
  context: Schema.optionalKey(
    Schema.Struct({
      client_id: Schema.optionalKey(nullableString),
    }),
  ),
});

const DataSchema = Schema.Struct({
  type: Schema.optionalKey(nullableString),
  status: Schema.optionalKey(nullableString),
  user_id: Schema.optionalKey(nullableString),
  id: Schema.optionalKey(nullableString),
  email: Schema.optionalKey(nullableString),
  ip_address: Schema.optionalKey(nullableString),
  user_agent: Schema.optionalKey(nullableString),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(nullableString),
      message: Schema.optionalKey(nullableString),
    }),
  ),
});

const METHOD: Record<string, AuthMethod> = {
  password: "password",
  oauth: "social",
  sso: "enterprise_sso",
  magic_auth: "passwordless",
  email_verification: "passwordless",
  mfa: "mfa",
  passkey: "passkey",
};

const neutralTypeOf = (event: string): string => {
  // WorkOS emits a success event per step, even when MFA is still pending.
  // Only session.created means the login completed.
  if (event.startsWith("authentication.") && event.endsWith("_succeeded")) {
    return "provider_event";
  }
  if (event.startsWith("authentication.") && event.endsWith("_failed")) {
    return "login_failure";
  }
  switch (event) {
    case "session.created":
      return "login_success";
    case "session.revoked":
      return "logout_success";
    case "user.created":
      return "signup_success";
    default:
      return "provider_event";
  }
};

const journeyKindOf = (event: string): string | undefined => {
  if (event === "user.created") return "signup";
  if (event === "password_reset.succeeded") return "reset";
  return undefined;
};

export const parseWorkOsWebhook = (
  body: unknown,
  context: ParseContext,
): Effect.Effect<ProviderEvent[], FeedError> =>
  Effect.sync(() => {
    const envelope = Schema.decodeUnknownOption(EnvelopeSchema)(body);
    if (Option.isNone(envelope)) return [];
    const payload = envelope.value;

    const payloadId = payload.id ?? undefined;
    if (payloadId === undefined || payloadId.length === 0) return [];

    const atMs = payload.created_at.getTime();

    const emptyData: typeof DataSchema.Type = {};
    const decodedData =
      payload.data === undefined
        ? Option.some(emptyData)
        : Schema.decodeUnknownOption(DataSchema)(payload.data);
    if (Option.isNone(decodedData)) return [];
    const data = decodedData.value;

    const neutral = neutralTypeOf(payload.event);
    const kind = journeyKindOf(payload.event);
    const failed = neutral === "login_failure" || data.status === "failed";
    const errorCode = failed ? (data.error?.code ?? undefined) : undefined;

    // user.* payloads carry the user id as `id`, not `user_id`.
    const userId =
      data.user_id ??
      (payload.event.startsWith("user.") ? (data.id ?? undefined) : undefined);
    const userHash =
      userId === undefined ? undefined : context.hashUser(userId);
    const clientId = payload.context?.client_id ?? undefined;
    const vendorType = data.type ?? undefined;
    const method = vendorType === undefined ? undefined : METHOD[vendorType];

    return [
      {
        id: `workos_${payloadId}`,
        provider: "workos",
        tenant: "",
        type: neutral,
        atMs,
        hints: {
          ...(userHash === undefined ? {} : { userHash }),
          ...(clientId === undefined ? {} : { clientId }),
        },
        attributes: {
          "auth.provider": "workos",
          ...(kind === undefined ? {} : { "auth.journey.kind": kind }),
          ...(clientId === undefined ? {} : { "auth.client_id": clientId }),
          ...(method === undefined ? {} : { "auth.method": method }),
          ...(vendorType === undefined
            ? {}
            : { "auth.method.vendor_name": vendorType }),
          ...(userHash === undefined ? {} : { "auth.user.hash": userHash }),
          ...(failed ? { "auth.error.source": "provider" } : {}),
          ...(errorCode === undefined || errorCode.length === 0
            ? {}
            : { "auth.error.vendor_code": errorCode }),
          ...(payload.event === "password_reset.succeeded"
            ? { "auth.outcome": "success" }
            : {}),
        },
      },
    ];
  });

export function classifyWorkOsType(
  type: string,
  event: ProviderEvent,
): { outcome?: Outcome; errorCode?: string } {
  const outcome = outcomeOfProviderEvent(type);
  const vendorCode = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.String)(
      event.attributes["auth.error.vendor_code"],
    ),
  );
  return {
    ...(outcome === undefined ? {} : { outcome }),
    ...(vendorCode === undefined ? {} : { errorCode: vendorCode }),
  };
}

export const workosFeed: Feed<WorkOsFeedSettings> = {
  path: WORKOS_FEED_PATH,
  verify: verifyWorkOsWebhook,
  parse: parseWorkOsWebhook,
};
