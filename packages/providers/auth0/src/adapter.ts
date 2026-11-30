import type {
  ConfigSnapshot,
  ConnectionConfig,
  HookConfig,
  ProviderAdapter,
} from "@auththread/adapter-kit";
import {
  certificateFingerprint,
  ProviderError,
  sealConfigSnapshot,
} from "@auththread/adapter-kit";
import { compareStrings, type ProviderEvent } from "@auththread/schema";
import { Clock, Effect, Option, Schema } from "effect";
import { auth0Browser } from "./browser.ts";
import {
  AUTH0_FEED_PATH,
  type Auth0FeedSettings,
  classifyAuth0Type,
  parseLogStream,
  verifyLogStream,
} from "./feed.ts";
import { classifyAuth0Screen } from "./screens.ts";

const vendorCode = (event: ProviderEvent): string =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Schema.String)(
      event.attributes["auth.error.vendor_code"],
    ),
    () => "",
  );

const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const REQUEST_TIMEOUT_MS = 15_000;

const ActionTriggerSchema = Schema.Struct({
  id: Schema.String,
  version: Schema.optionalKey(Schema.String),
});

const ActionSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  runtime: Schema.optionalKey(Schema.String),
  supported_triggers: Schema.optionalKey(Schema.Array(ActionTriggerSchema)),
  version_id: Schema.optionalKey(Schema.String),
  updated_at: Schema.optionalKey(Schema.String),
});

const ActionsResponseSchema = Schema.Struct({
  // Required: an empty 200 body must fail, not report every hook as removed.
  actions: Schema.Array(ActionSchema),
});

const ConnectionSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.optionalKey(Schema.String),
  display_name: Schema.optionalKey(Schema.String),
  strategy: Schema.String.check(Schema.isMinLength(1)),
  realms: Schema.optionalKey(Schema.Array(Schema.String)),
  is_domain_connection: Schema.optionalKey(Schema.Boolean),
  show_as_button: Schema.optionalKey(Schema.Boolean),
  authentication: Schema.optionalKey(
    Schema.Struct({ active: Schema.optionalKey(Schema.Boolean) }),
  ),
  connected_accounts: Schema.optionalKey(
    Schema.Struct({ active: Schema.optionalKey(Schema.Boolean) }),
  ),
  options: Schema.optionalKey(Schema.Unknown),
});

const ConnectionPageSchema = Schema.Struct({
  // Required: an empty 200 body must fail, not baseline an empty tenant.
  connections: Schema.Array(ConnectionSchema),
  next: Schema.optionalKey(Schema.String),
});

/** Explicit allowlist. A denylist misses keys such as `decryptionKey`. */
const SAFE_OPTION_KEYS = [
  "signInEndpoint",
  "signOutEndpoint",
  "destinationUrl",
  "recipientUrl",
  "protocolBinding",
  "signatureAlgorithm",
  "digestAlgorithm",
  "signSAMLRequest",
  "disableSignout",
  "debug",
  "user_id_attribute",
  "metadataUrl",
  "discovery_url",
  "authorizationURL",
  "tokenURL",
  "userinfoURL",
  "jwks_uri",
  "issuer",
  "scope",
  "client_id",
  "type",
  "icon_url",
  "api_scope",
  "connection_settings",
  "schema_version",
] as const;

const SETTING_VALUE = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
]);

const stringArrayOf = (value: unknown): readonly string[] =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Schema.Array(Schema.String))(value),
    () => [],
  );

const protocolOf = (strategy: string): "saml" | "oidc" | "oauth2" | "other" => {
  const value = strategy.toLowerCase();
  if (["samlp", "waad", "adfs", "pingfederate"].includes(value)) {
    return "saml";
  }
  if (
    ["oidc", "okta", "google-apps", "google-apps-enterprise"].includes(value)
  ) {
    return "oidc";
  }
  if (value.includes("oauth")) return "oauth2";
  return "other";
};

const connectionDomains = (connection: typeof ConnectionSchema.Type) => {
  const options = Schema.decodeUnknownOption(
    Schema.Record(Schema.String, Schema.Unknown),
  )(connection.options);
  const aliases = Option.isSome(options)
    ? stringArrayOf(options.value.domain_aliases)
    : [];
  return [...new Set([...(connection.realms ?? []), ...aliases])].sort(
    compareStrings,
  );
};

const optionsOf = (
  connection: typeof ConnectionSchema.Type,
): Effect.Effect<Readonly<Record<string, unknown>>, ProviderError> =>
  Effect.gen(function* () {
    if (connection.options === undefined) {
      return yield* new ProviderError({
        provider: "auth0",
        message: `auth0 connection ${connection.id} has no options; grant the read:connections_options scope`,
      });
    }
    const decoded = Schema.decodeUnknownOption(
      Schema.Record(Schema.String, Schema.Unknown),
    )(connection.options);
    if (Option.isNone(decoded)) {
      return yield* new ProviderError({
        provider: "auth0",
        message: `auth0 connection ${connection.id} has invalid options; grant the read:connections_options scope`,
      });
    }
    return decoded.value;
  });

const thumbprintOf = (value: string): string | undefined => {
  const normalised = value.split(":").join("").trim().toLowerCase();
  return normalised.length === 0 ? undefined : `thumbprint:${normalised}`;
};

const signingCertificates = (options: Readonly<Record<string, unknown>>) => {
  const fingerprints = new Set<string>();

  const signingCert = Schema.decodeUnknownOption(Schema.String)(
    options.signingCert,
  );
  if (Option.isSome(signingCert) && signingCert.value.length > 0) {
    fingerprints.add(certificateFingerprint(signingCert.value));
  }

  const deprecatedCert = Schema.decodeUnknownOption(Schema.String)(
    options.cert,
  );
  if (Option.isSome(deprecatedCert) && deprecatedCert.value.length > 0) {
    fingerprints.add(certificateFingerprint(deprecatedCert.value));
  }

  for (const value of [
    ...stringArrayOf(options.thumbprints),
    ...stringArrayOf(options.prev_thumbprints),
  ]) {
    const fingerprint = thumbprintOf(value);
    if (fingerprint !== undefined) fingerprints.add(fingerprint);
  }

  return [...fingerprints]
    .sort(compareStrings)
    .map((fingerprint) => ({ fingerprint }));
};

const connectionClaims = (options: Readonly<Record<string, unknown>>) => {
  const fieldsMap = Schema.decodeUnknownOption(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Array(Schema.String)]),
    ),
  )(options.fieldsMap);
  if (Option.isNone(fieldsMap)) return {};
  return fieldsMap.value;
};

const connectionSettings = (
  connection: typeof ConnectionSchema.Type,
  options: Readonly<Record<string, unknown>>,
) => {
  const settings: Record<string, string | number | boolean> = {};
  for (const key of SAFE_OPTION_KEYS) {
    const value = Schema.decodeUnknownOption(SETTING_VALUE)(options[key]);
    if (Option.isSome(value)) settings[key] = value.value;
  }

  if (connection.connected_accounts?.active !== undefined) {
    settings.connected_accounts_active = connection.connected_accounts.active;
  }
  if (connection.is_domain_connection !== undefined) {
    settings.is_domain_connection = connection.is_domain_connection;
  }
  if (connection.show_as_button !== undefined) {
    settings.show_as_button = connection.show_as_button;
  }
  return settings;
};

const normaliseConnection = (
  connection: typeof ConnectionSchema.Type,
): Effect.Effect<ConnectionConfig, ProviderError> =>
  Effect.gen(function* () {
    const options = yield* optionsOf(connection);
    return {
      id: connection.id,
      ...(connection.display_name === undefined && connection.name === undefined
        ? {}
        : { name: connection.display_name ?? connection.name }),
      strategy: connection.strategy,
      protocol: protocolOf(connection.strategy),
      ...(connection.authentication?.active === undefined
        ? {}
        : { enabled: connection.authentication.active }),
      domains: connectionDomains(connection),
      signingCerts: signingCertificates(options),
      claims: connectionClaims(options),
      settings: connectionSettings(connection, options),
    };
  });

const getJson = (
  url: string,
  token: string,
): Effect.Effect<unknown, ProviderError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        globalThis.fetch(url, {
          headers: { authorization: `Bearer ${token}` },
          // Abort on the effect's scope or timeout, or after 15s on this call.
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ]),
        }),
      catch: (cause) =>
        new ProviderError({
          provider: "auth0",
          message: "auth0 management request failed",
          cause,
        }),
    });
    if (!response.ok) {
      return yield* new ProviderError({
        provider: "auth0",
        message: `auth0 management responded ${response.status}`,
      });
    }
    return yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) =>
        new ProviderError({
          provider: "auth0",
          message: "auth0 management returned invalid JSON",
          cause,
        }),
    });
  });

const decodeOrFail = <A>(
  schema: Schema.Decoder<A>,
  body: unknown,
  label: string,
): Effect.Effect<A, ProviderError> =>
  Effect.fromResult(Schema.decodeUnknownResult(schema)(body)).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderError({
          provider: "auth0",
          message: `invalid auth0 ${label} response: ${cause.message}`,
        }),
    ),
  );

const fetchConnections = (
  domain: string,
  token: string,
): Effect.Effect<(typeof ConnectionSchema.Type)[], ProviderError> =>
  Effect.gen(function* () {
    const all: (typeof ConnectionSchema.Type)[] = [];
    let from: string | undefined;

    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`https://${domain}/api/v2/connections`);
      url.searchParams.set("take", String(PAGE_SIZE));
      if (from !== undefined) url.searchParams.set("from", from);

      const body = yield* getJson(url.toString(), token);
      const page = Schema.decodeUnknownOption(ConnectionPageSchema)(body);
      const array = Schema.decodeUnknownOption(Schema.Array(ConnectionSchema))(
        body,
      );

      let connections: readonly (typeof ConnectionSchema.Type)[];
      let next: string | undefined;
      if (Option.isSome(page)) {
        connections = page.value.connections ?? [];
        next = page.value.next;
      } else if (Option.isSome(array)) {
        connections = array.value;
      } else {
        return yield* new ProviderError({
          provider: "auth0",
          message: "invalid auth0 connections response",
        });
      }

      all.push(...connections);
      if (next === undefined || next.length === 0) return all;
      from = next;
    }

    return yield* new ProviderError({
      provider: "auth0",
      message:
        "auth0 connections pagination exceeded 50 pages; refusing to truncate",
    });
  });

const fetchActions = (
  domain: string,
  token: string,
): Effect.Effect<(typeof ActionSchema.Type)[], ProviderError> =>
  Effect.gen(function* () {
    const all: (typeof ActionSchema.Type)[] = [];

    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`https://${domain}/api/v2/actions/actions`);
      url.searchParams.set("per_page", String(PAGE_SIZE));
      url.searchParams.set("page", String(page));

      const body = yield* getJson(url.toString(), token);
      const decoded = yield* decodeOrFail(
        ActionsResponseSchema,
        body,
        "actions",
      );
      const actions = decoded.actions;
      all.push(...actions);
      if (actions.length < PAGE_SIZE) return all;
    }

    return yield* new ProviderError({
      provider: "auth0",
      message:
        "auth0 actions pagination exceeded 50 pages; refusing to truncate",
    });
  });

const hooksOf = (
  actions: readonly (typeof ActionSchema.Type)[],
): HookConfig[] =>
  actions.map((action) => {
    // A trigger version change is a real drift signal, so keep it in the value.
    const triggers = action.supported_triggers?.map((trigger) =>
      trigger.version === undefined
        ? trigger.id
        : `${trigger.id}@${trigger.version}`,
    );
    const parsedUpdatedAt =
      action.updated_at === undefined
        ? undefined
        : Date.parse(action.updated_at);
    const updatedAt =
      parsedUpdatedAt !== undefined && Number.isFinite(parsedUpdatedAt)
        ? parsedUpdatedAt
        : undefined;
    return {
      id: action.id,
      name: action.name ?? action.id,
      version: action.version_id ?? "unknown",
      ...(action.status === undefined ? {} : { status: action.status }),
      ...(action.runtime === undefined ? {} : { runtime: action.runtime }),
      ...(triggers === undefined
        ? {}
        : { triggers: triggers.sort(compareStrings) }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    };
  });

const fetchConfig = (
  settings: Auth0FeedSettings,
): Effect.Effect<ConfigSnapshot, ProviderError> =>
  Effect.gen(function* () {
    if (
      settings.domain === undefined ||
      settings.managementToken === undefined
    ) {
      return yield* new ProviderError({
        provider: "auth0",
        message: "auth0 config needs domain and managementToken",
      });
    }

    const rawConnections = yield* fetchConnections(
      settings.domain,
      settings.managementToken,
    );
    const rawActions = yield* fetchActions(
      settings.domain,
      settings.managementToken,
    );
    const connections = yield* Effect.forEach(
      rawConnections,
      normaliseConnection,
      { concurrency: 1 },
    );
    const fetchedAt = yield* Clock.currentTimeMillis;

    return sealConfigSnapshot(
      {
        provider: "auth0",
        connections,
        hooks: hooksOf(rawActions),
      },
      fetchedAt,
    );
  });

export const auth0Adapter: ProviderAdapter<Auth0FeedSettings> = {
  id: "auth0",
  capabilities: ["browser", "event-feed", "hooks", "hosted-page", "config"],
  authorizeParams: (traceId) => auth0Browser.authorizeParams(traceId),
  feeds: [
    {
      path: AUTH0_FEED_PATH,
      verify: verifyLogStream,
      parse: parseLogStream,
    },
  ],
  correlate: (event) =>
    event.traceId === undefined
      ? { kind: "hints", hints: event.hints }
      : { kind: "exact", traceId: event.traceId },
  classify: (event) => classifyAuth0Type(vendorCode(event)),
  classifyUiScreen: classifyAuth0Screen,
  fetchConfig,
};
