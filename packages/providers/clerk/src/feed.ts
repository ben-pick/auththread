import type {
  Feed,
  FeedError,
  FeedRequest,
  ParseContext,
} from "@auththread/adapter-kit";
import { verifyStandardWebhook } from "@auththread/adapter-kit";
import {
  isSignupEventType,
  type Outcome,
  outcomeOfProviderEvent,
  type ProviderEvent,
} from "@auththread/schema";
import { Effect, Option, Schema } from "effect";

export const ClerkFeedSettingsSchema = Schema.Struct({
  feedSecret: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
});

export type ClerkFeedSettings = Schema.Schema.Type<
  typeof ClerkFeedSettingsSchema
>;

export const CLERK_FEED_PATH = "/webhook";

const NEUTRAL_TYPE: Record<string, string> = {
  "session.created": "login_success",
  "session.ended": "logout_success",
  "session.removed": "logout_success",
  "session.revoked": "logout_success",
  "user.created": "signup_success",
};

const DataSchema = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  object: Schema.optionalKey(Schema.String),
  user_id: Schema.optionalKey(Schema.String),
  client_id: Schema.optionalKey(Schema.String),
  created_at: Schema.optionalKey(Schema.Number),
});

const EnvelopeSchema = Schema.Struct({
  object: Schema.optionalKey(Schema.Literal("event")),
  type: Schema.String,
  timestamp: Schema.optionalKey(Schema.Number),
  instance_id: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(DataSchema),
});

type Envelope = Schema.Schema.Type<typeof EnvelopeSchema>;

const userIdOf = (envelope: Envelope): string | undefined => {
  if (envelope.type.startsWith("user.")) return envelope.data?.id;
  if (envelope.type.startsWith("session.")) return envelope.data?.user_id;
  return undefined;
};

const eventOf = (
  envelope: Envelope,
  data: typeof DataSchema.Type,
  context: ParseContext,
): ProviderEvent[] => {
  const atMs = envelope.timestamp ?? data.created_at;
  if (atMs === undefined || !Number.isFinite(atMs)) return [];

  const dataId = data.id;
  if (dataId === undefined) return [];

  const neutral = NEUTRAL_TYPE[envelope.type] ?? "provider_event";
  const kind = isSignupEventType(neutral) ? "signup" : undefined;

  const rawUserId = userIdOf(envelope);
  const userHash =
    rawUserId === undefined ? undefined : context.hashUser(rawUserId);
  const clientId = data.client_id;

  return [
    {
      // The provider id is hashed so the event id never carries a raw identifier.
      id: `clerk_${envelope.type}_${context.hashUser(dataId)}`,
      provider: "clerk",
      tenant: "",
      type: neutral,
      atMs,
      hints: {
        ...(userHash === undefined ? {} : { userHash }),
        ...(clientId === undefined ? {} : { clientId }),
      },
      attributes: {
        "auth.provider": "clerk",
        ...(kind === undefined ? {} : { "auth.journey.kind": kind }),
        ...(userHash === undefined ? {} : { "auth.user.hash": userHash }),
        ...(clientId === undefined ? {} : { "auth.client_id": clientId }),
      },
    },
  ];
};

export const parseClerkWebhook = (
  body: unknown,
  context: ParseContext,
): Effect.Effect<ProviderEvent[], FeedError> =>
  Effect.sync(() => {
    const decoded = Schema.decodeUnknownOption(EnvelopeSchema)(body);
    if (Option.isNone(decoded)) return [];

    const envelope = decoded.value;
    const data = envelope.data;
    if (data === undefined) return [];

    return eventOf(envelope, data, context);
  });

export const verifyClerkWebhook = (
  request: FeedRequest,
  settings: ClerkFeedSettings,
): Effect.Effect<boolean, FeedError> =>
  Effect.gen(function* () {
    const decoded = Schema.decodeUnknownOption(ClerkFeedSettingsSchema)(
      settings,
    );
    if (Option.isNone(decoded)) return false;
    return yield* verifyStandardWebhook(request, decoded.value.feedSecret);
  });

export function classifyClerkType(type: string): {
  outcome?: Outcome;
  errorCode?: string;
} {
  const neutral = NEUTRAL_TYPE[type] ?? type;
  const outcome = outcomeOfProviderEvent(neutral);
  return outcome === undefined ? {} : { outcome };
}

export const clerkFeed: Feed<ClerkFeedSettings> = {
  path: CLERK_FEED_PATH,
  verify: verifyClerkWebhook,
  parse: parseClerkWebhook,
};
