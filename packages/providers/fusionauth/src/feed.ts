import type {
  Feed,
  FeedError,
  FeedRequest,
  ParseContext,
} from "@auththread/adapter-kit";
import {
  base64UrlDecode,
  hmacSha256,
  sha256Base64,
  timingSafeEqual,
} from "@auththread/adapter-kit";
import {
  type AuthMethod,
  type JourneyKind,
  type Outcome,
  outcomeOfProviderEvent,
  type ProviderEvent,
} from "@auththread/schema";
import { Effect, Option, Schema } from "effect";

export const FusionAuthFeedSettingsSchema = Schema.Struct({
  feedSecret: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  signingKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
});

export type FusionAuthFeedSettings = Schema.Schema.Type<
  typeof FusionAuthFeedSettingsSchema
>;

export const FUSIONAUTH_FEED_PATH = "/webhook";
export const FUSIONAUTH_FEED_SECRET_HEADER = "x-auththread-feed-secret";
export const FUSIONAUTH_SIGNATURE_HEADER = "x-fusionauth-signature-jwt";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const NEUTRAL_TYPE: Record<string, string> = {
  "user.login.success": "login_success",
  "user.login.failed": "login_failure",
  "user.login.suspicious": "provider_event",
  "user.registration.create": "provider_event",
  "user.registration.create.complete": "signup_success",
  "user.password.reset.success": "provider_event",
};

const METHOD: Record<string, AuthMethod> = {
  PASSWORD: "password",
  PASSWORDLESS: "passwordless",
  PIN: "passwordless",
  DEVICE: "passwordless",
  PASSKEY: "passkey",
  WebAuthn: "passkey",
  SAMLv2: "enterprise_sso",
  SAML: "enterprise_sso",
  OIDC: "enterprise_sso",
  OPENID_CONNECT: "enterprise_sso",
  APPLE: "social",
  FACEBOOK: "social",
  GOOGLE: "social",
  LINKEDIN: "social",
  TWITTER: "social",
  XBOX: "social",
  Xbox: "social",
  EPICGAMES: "social",
  EpicGames: "social",
  NVIDIA: "social",
  HYPR: "social",
};

const JwtHeaderSchema = Schema.fromJsonString(
  Schema.Struct({ alg: Schema.String }),
);

const JwtPayloadSchema = Schema.fromJsonString(
  Schema.Struct({ request_body_sha256: Schema.String }),
);

const UserSchema = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
});

const ReasonSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
});

const EventSchema = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  type: Schema.String,
  createInstant: Schema.Number,
  authenticationType: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(UserSchema),
  reason: Schema.optionalKey(ReasonSchema),
});

const EnvelopeSchema = Schema.Struct({ event: EventSchema });

const headerValue = (
  request: FeedRequest,
  name: string,
): string | undefined => {
  const direct = request.headers[name];
  if (direct !== undefined) return direct;
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === name && value !== undefined) return value;
  }
  return undefined;
};

const constantTimeEqual = (left: string, right: string): boolean =>
  timingSafeEqual(encoder.encode(left), encoder.encode(right));

const decodeBase64UrlText = (value: string): string | undefined => {
  const bytes = base64UrlDecode(value);
  return bytes === undefined ? undefined : decoder.decode(bytes);
};

const verifyFeedSecret = (
  request: FeedRequest,
  feedSecret: string,
): boolean => {
  const provided = headerValue(request, FUSIONAUTH_FEED_SECRET_HEADER);
  return provided !== undefined && constantTimeEqual(provided, feedSecret);
};

/**
 * FusionAuth's opt-in signing scheme: an HS256 JWT whose only claim is the
 * base64 SHA-256 of the exact request bytes. Any decode, algorithm or digest
 * mismatch fails closed.
 */
const verifySigningKey = (
  request: FeedRequest,
  signingKey: string,
): Effect.Effect<boolean, FeedError> =>
  Effect.gen(function* () {
    const token = headerValue(request, FUSIONAUTH_SIGNATURE_HEADER);
    if (token === undefined) return false;

    const [encodedHeader, encodedPayload, encodedSignature, ...rest] = token
      .trim()
      .split(".");
    if (
      encodedHeader === undefined ||
      encodedPayload === undefined ||
      encodedSignature === undefined ||
      rest.length > 0
    )
      return false;

    const headerText = decodeBase64UrlText(encodedHeader);
    if (headerText === undefined) return false;
    const header = Schema.decodeUnknownOption(JwtHeaderSchema)(headerText);
    if (Option.isNone(header) || header.value.alg !== "HS256") return false;

    const expected = yield* hmacSha256(
      signingKey,
      `${encodedHeader}.${encodedPayload}`,
    );
    const provided = base64UrlDecode(encodedSignature);
    if (provided === undefined || !timingSafeEqual(provided, expected))
      return false;

    const payloadText = decodeBase64UrlText(encodedPayload);
    if (payloadText === undefined) return false;
    const payload = Schema.decodeUnknownOption(JwtPayloadSchema)(payloadText);
    if (Option.isNone(payload)) return false;

    const digest = yield* sha256Base64(request.body);
    return constantTimeEqual(payload.value.request_body_sha256, digest);
  }).pipe(Effect.catch(() => Effect.succeed(false)));

export const verifyFusionAuthWebhook = (
  request: FeedRequest,
  settings: FusionAuthFeedSettings,
): Effect.Effect<boolean, FeedError> =>
  Effect.gen(function* () {
    const decoded = Schema.decodeUnknownOption(FusionAuthFeedSettingsSchema)(
      settings,
    );
    if (Option.isNone(decoded)) return false;
    const { feedSecret, signingKey } = decoded.value;

    if (
      feedSecret !== undefined &&
      feedSecret.trim().length > 0 &&
      verifyFeedSecret(request, feedSecret)
    )
      return true;
    if (signingKey === undefined || signingKey.trim().length === 0)
      return false;

    return yield* verifySigningKey(request, signingKey);
  });

const neutralType = (type: string): string =>
  NEUTRAL_TYPE[type] ?? "provider_event";

const journeyKind = (type: string): JourneyKind | undefined => {
  switch (type) {
    case "user.registration.create":
    case "user.registration.create.complete":
      return "signup";
    case "user.password.reset.success":
      return "reset";
    default:
      return undefined;
  }
};

const eventOf = (
  event: typeof EventSchema.Type,
  context: ParseContext,
): ProviderEvent[] => {
  if (!Number.isFinite(event.createInstant)) return [];
  if (event.id === undefined || event.id.length === 0) return [];

  const userId = event.user?.id;
  const userHash =
    userId === undefined || userId.length === 0
      ? undefined
      : context.hashUser(userId);
  const vendorMethod = event.authenticationType;
  const method = vendorMethod === undefined ? undefined : METHOD[vendorMethod];
  const kind = journeyKind(event.type);
  const failed = event.type === "user.login.failed";
  const suspicious = event.type === "user.login.suspicious";
  const resetSuccess = event.type === "user.password.reset.success";
  const vendorCode =
    (failed ? event.reason?.code : undefined) ??
    (suspicious ? "user.login.suspicious" : undefined);

  return [
    {
      id: `fusionauth_${event.id}`,
      provider: "fusionauth",
      tenant: "",
      type: neutralType(event.type),
      atMs: event.createInstant,
      hints: {
        ...(userHash === undefined ? {} : { userHash }),
      },
      attributes: {
        "auth.provider": "fusionauth",
        ...(kind === undefined ? {} : { "auth.journey.kind": kind }),
        ...(vendorMethod === undefined
          ? {}
          : { "auth.method.vendor_name": vendorMethod }),
        ...(method === undefined ? {} : { "auth.method": method }),
        ...(userHash === undefined ? {} : { "auth.user.hash": userHash }),
        ...(vendorCode === undefined
          ? {}
          : { "auth.error.vendor_code": vendorCode }),
        ...(failed || suspicious ? { "auth.error.source": "provider" } : {}),
        ...(resetSuccess ? { "auth.outcome": "success" } : {}),
      },
    },
  ];
};

export const parseFusionAuthWebhook = (
  body: unknown,
  context: ParseContext,
): Effect.Effect<ProviderEvent[], FeedError> =>
  Effect.sync(() => {
    const decoded = Schema.decodeUnknownOption(EnvelopeSchema)(body);
    return Option.isNone(decoded) ? [] : eventOf(decoded.value.event, context);
  });

export const classifyFusionAuthType = (
  type: string,
  event: ProviderEvent,
): { outcome?: Outcome; errorCode?: string } => {
  const outcome = outcomeOfProviderEvent(type);
  const errorCode = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.String)(
      event.attributes["auth.error.vendor_code"],
    ),
  );

  return {
    ...(outcome === undefined ? {} : { outcome }),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
};

export const fusionAuthFeed: Feed<FusionAuthFeedSettings> = {
  path: FUSIONAUTH_FEED_PATH,
  verify: verifyFusionAuthWebhook,
  parse: parseFusionAuthWebhook,
};
