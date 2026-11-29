import { Clock, Effect } from "effect";
import { FeedError } from "./errors.ts";
import type { FeedRequest } from "./provider.ts";

const encoder = new TextEncoder();

/** Standard Webhooks and Svix reject a signature older than five minutes. */
export const STANDARD_WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

export interface StandardWebhookOptions {
  /** Reject a signed timestamp further from now than this. 0 disables the check. */
  readonly toleranceMs?: number;
  /** Test seam. Production reads the Effect `Clock`. */
  readonly now?: Effect.Effect<number>;
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Pure decoder, so a malformed secret cannot throw at the feed boundary. */
export const base64Decode = (value: string): Uint8Array | undefined => {
  const compact = value.replace(/\s/g, "").replace(/=+$/, "");
  if (compact.length % 4 === 1) return undefined;
  const padded = compact.padEnd(
    compact.length + ((4 - (compact.length % 4)) % 4),
    "=",
  );
  const padding = padded.endsWith("==") ? 2 : padded.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((padded.length / 4) * 3 - padding);
  let offset = 0;
  let buffer = 0;
  let bits = 0;
  for (const character of compact) {
    const index = BASE64_ALPHABET.indexOf(character);
    if (index === -1) return undefined;
    buffer = (buffer << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[offset] = (buffer >> bits) & 0xff;
      offset += 1;
    }
  }
  return bytes;
};

export const base64Encode = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes));

export const base64UrlDecode = (value: string): Uint8Array | undefined =>
  base64Decode(value.replace(/-/g, "+").replace(/_/g, "/"));

/** Constant-time comparison. Lengths are public, so an early length check is safe. */
export const timingSafeEqual = (
  left: Uint8Array,
  right: Uint8Array,
): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= (left[index] as number) ^ (right[index] as number);
  }
  return difference === 0;
};

const cryptoFailure = (message: string, cause: unknown): FeedError =>
  new FeedError({ message, cause });

/** WebCrypto types demand an ArrayBuffer-backed view, not a shared buffer. */
const arrayBufferOf = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

export const hmacSha256 = (
  secret: string | Uint8Array,
  message: string,
): Effect.Effect<Uint8Array, FeedError> =>
  Effect.tryPromise({
    try: async () => {
      const key = await globalThis.crypto.subtle.importKey(
        "raw",
        arrayBufferOf(
          typeof secret === "string" ? encoder.encode(secret) : secret,
        ),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = await globalThis.crypto.subtle.sign(
        "HMAC",
        key,
        arrayBufferOf(encoder.encode(message)),
      );
      return new Uint8Array(signature);
    },
    catch: (cause) =>
      cryptoFailure("webhook signature could not be computed", cause),
  });

export const hmacSha256Hex = (
  secret: string | Uint8Array,
  message: string,
): Effect.Effect<string, FeedError> =>
  hmacSha256(secret, message).pipe(
    Effect.map((bytes) =>
      Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );

export const sha256Base64 = (
  message: string,
): Effect.Effect<string, FeedError> =>
  Effect.tryPromise({
    try: async () => {
      const digest = await globalThis.crypto.subtle.digest(
        "SHA-256",
        arrayBufferOf(encoder.encode(message)),
      );
      return base64Encode(new Uint8Array(digest));
    },
    catch: (cause) => cryptoFailure("body digest could not be computed", cause),
  });

const standardWebhookKey = (secret: string): Uint8Array | undefined => {
  const trimmed = secret.trim();
  if (trimmed.length === 0) return undefined;
  const withoutVersion = trimmed.startsWith("v1,") ? trimmed.slice(3) : trimmed;
  const encoded = withoutVersion.startsWith("whsec_")
    ? withoutVersion.slice("whsec_".length)
    : withoutVersion;
  const bytes = base64Decode(encoded);
  return bytes === undefined || bytes.length === 0 ? undefined : bytes;
};

const header = (
  request: FeedRequest,
  ...names: readonly string[]
): string | undefined => {
  const entries = Object.entries(request.headers);
  for (const name of names) {
    const direct = request.headers[name];
    if (direct !== undefined) return direct;
    for (const [key, value] of entries) {
      if (key.toLowerCase() === name && value !== undefined) return value;
    }
  }
  return undefined;
};

/**
 * Verify a Standard Webhooks (Svix-compatible) signature over the raw body.
 * Clerk, Stytch and Supabase send this scheme. Fail closed when the secret is
 * missing or malformed.
 */
export const verifyStandardWebhook = (
  request: FeedRequest,
  secret: string | undefined,
  options: StandardWebhookOptions = {},
): Effect.Effect<boolean, FeedError> =>
  Effect.gen(function* () {
    if (secret === undefined) return false;
    const key = standardWebhookKey(secret);
    if (key === undefined) return false;

    const id = header(request, "webhook-id", "svix-id");
    const timestamp = header(request, "webhook-timestamp", "svix-timestamp");
    const signatures = header(request, "webhook-signature", "svix-signature");
    if (id === undefined || timestamp === undefined || signatures === undefined)
      return false;
    if (!/^\d+$/.test(timestamp)) return false;

    const toleranceMs = options.toleranceMs ?? STANDARD_WEBHOOK_TOLERANCE_MS;
    if (toleranceMs > 0) {
      const nowEffect = options.now ?? Clock.currentTimeMillis;
      const nowMs = yield* nowEffect;
      if (Math.abs(nowMs - Number(timestamp) * 1000) > toleranceMs)
        return false;
    }

    const expected = yield* hmacSha256(
      key,
      `${id}.${timestamp}.${request.body}`,
    );
    for (const entry of signatures.split(" ")) {
      const comma = entry.indexOf(",");
      if (comma === -1) continue;
      if (entry.slice(0, comma) !== "v1") continue;
      const provided = base64Decode(entry.slice(comma + 1));
      if (provided !== undefined && timingSafeEqual(provided, expected))
        return true;
    }
    return false;
  });
