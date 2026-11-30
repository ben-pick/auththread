import { compareStrings, sha256Hex } from "@auththread/schema";
import { Schema } from "effect";

export const CONFIG_SNAPSHOT_VERSION = "1" as const;

/** A SHA-256 hex digest. Schema owns the format so runners do not hand-roll it. */
export const ConfigHashSchema = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/),
);

/** A derived hint. `strategy` is the provider's exact value and the primary key for changes. */
export const CONNECTION_PROTOCOLS = [
  "saml",
  "oidc",
  "oauth2",
  "other",
] as const;

export type ConnectionProtocol = (typeof CONNECTION_PROTOCOLS)[number];

export const SigningCertificateSchema = Schema.Struct({
  fingerprint: Schema.String.check(Schema.isMinLength(1)),
});

export type SigningCertificate = Schema.Schema.Type<
  typeof SigningCertificateSchema
>;

export const ConnectionConfigSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.optionalKey(Schema.String),
  strategy: Schema.String.check(Schema.isMinLength(1)),
  protocol: Schema.Literals(CONNECTION_PROTOCOLS),
  enabled: Schema.optionalKey(Schema.Boolean),
  domains: Schema.Array(Schema.String),
  signingCerts: Schema.Array(SigningCertificateSchema),
  claims: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  ),
  settings: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
  ),
});

export type ConnectionConfig = Schema.Schema.Type<
  typeof ConnectionConfigSchema
>;

export const HookConfigSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  version: Schema.String,
  // Optional so a provider that omits the timestamp never turns "now" into a change.
  updatedAt: Schema.optionalKey(Schema.Number),
  status: Schema.optionalKey(Schema.String),
  runtime: Schema.optionalKey(Schema.String),
  triggers: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type HookConfig = Schema.Schema.Type<typeof HookConfigSchema>;

export const ConfigSnapshotSchema = Schema.Struct({
  version: Schema.Literal(CONFIG_SNAPSHOT_VERSION),
  provider: Schema.String.check(Schema.isMinLength(1)),
  fetchedAt: Schema.Number,
  hash: ConfigHashSchema,
  connections: Schema.Array(ConnectionConfigSchema),
  hooks: Schema.Array(HookConfigSchema),
}).check(
  Schema.makeFilter((snapshot) =>
    new Set(snapshot.connections.map((connection) => connection.id)).size ===
      snapshot.connections.length &&
    new Set(snapshot.hooks.map((hook) => hook.id)).size ===
      snapshot.hooks.length
      ? true
      : "connection and hook ids must be unique",
  ),
);

export type ConfigSnapshot = Schema.Schema.Type<typeof ConfigSnapshotSchema>;

export interface ConfigContent {
  readonly provider: string;
  readonly connections: readonly ConnectionConfig[];
  readonly hooks: readonly HookConfig[];
}

/**
 * SHA-256 of the normalised certificate body, not an X.509 thumbprint.
 *
 * PEM armour, line breaks and horizontal whitespace are removed first, so a PEM
 * certificate and the same certificate as bare base64 DER produce the same
 * fingerprint.
 */
export const certificateFingerprint = (certificate: string): string => {
  const parts = certificate.split("-----");
  const body = parts.length >= 4 ? (parts[2] ?? "") : certificate;
  return sha256Hex(
    body
      .split(" ")
      .join("")
      .split("\n")
      .join("")
      .split("\r")
      .join("")
      .split("\t")
      .join(""),
  );
};

const uniqueSorted = (values: readonly string[]): string[] =>
  [...new Set(values)].sort(compareStrings);

const sortedRecord = <Value>(
  values: Readonly<Record<string, Value>>,
): Record<string, Value> =>
  // Object.fromEntries defines own data properties, so a `__proto__` key is
  // hashed instead of changing the output record's prototype.
  Object.fromEntries(
    Object.keys(values)
      .sort(compareStrings)
      .flatMap((key) => {
        const value = values[key];
        return value === undefined ? [] : [[key, value] as const];
      }),
  );

const digestConnection = (connection: ConnectionConfig) => ({
  id: connection.id,
  ...(connection.name === undefined ? {} : { name: connection.name }),
  strategy: connection.strategy,
  protocol: connection.protocol,
  ...(connection.enabled === undefined ? {} : { enabled: connection.enabled }),
  domains: uniqueSorted(connection.domains),
  signingCerts: [...connection.signingCerts].sort((left, right) =>
    compareStrings(left.fingerprint, right.fingerprint),
  ),
  // Claim arrays keep the provider's order: a SAML fieldsMap array is an
  // ordered fallback list, not a set.
  claims: sortedRecord(connection.claims),
  settings: sortedRecord(connection.settings),
});

const digestHook = (hook: HookConfig) => ({
  id: hook.id,
  name: hook.name,
  version: hook.version,
  ...(hook.updatedAt === undefined ? {} : { updatedAt: hook.updatedAt }),
  ...(hook.status === undefined ? {} : { status: hook.status }),
  ...(hook.runtime === undefined ? {} : { runtime: hook.runtime }),
  ...(hook.triggers === undefined ? {} : { triggers: hook.triggers }),
});

/**
 * Stable JSON over the snapshot content. `fetchedAt` and `hash` are excluded so
 * a refetch at a different time does not produce a change.
 */
export const configDigest = (content: ConfigContent): string =>
  sha256Hex(
    JSON.stringify({
      version: CONFIG_SNAPSHOT_VERSION,
      provider: content.provider,
      connections: [...content.connections]
        .sort((left, right) => compareStrings(left.id, right.id))
        .map(digestConnection),
      hooks: [...content.hooks]
        .sort((left, right) => compareStrings(left.id, right.id))
        .map(digestHook),
    }),
  );

export const sealConfigSnapshot = (
  content: ConfigContent,
  fetchedAt: number,
): ConfigSnapshot => ({
  version: CONFIG_SNAPSHOT_VERSION,
  provider: content.provider,
  fetchedAt,
  hash: configDigest(content),
  connections: content.connections,
  hooks: content.hooks,
});
