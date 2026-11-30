import type {
  Attributes,
  CorrelationHints,
  Outcome,
  ProviderEvent,
  TraceId,
} from "@auththread/schema";
import type { Effect } from "effect";
import type { FeedError, ProviderError } from "./errors.ts";
import type { UiScreenClassification, UiScreenInput } from "./screen-map.ts";

export const CAPABILITIES = [
  "browser",
  "event-feed",
  "hooks",
  "hosted-page",
  "config",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export type Correlation =
  | { readonly kind: "exact"; readonly traceId: TraceId }
  | { readonly kind: "hints"; readonly hints: CorrelationHints };

export interface FeedRequest {
  readonly headers: Readonly<Record<string, string | undefined>>;
  /**
   * The raw request body. Signature schemes sign the exact bytes, so verify
   * this string and not a re-serialised payload.
   */
  readonly body: string;
}

export interface Feed<Settings = unknown> {
  /** Mounted under /v1/providers/<adapter id>/. */
  readonly path: string;
  verify(
    request: FeedRequest,
    settings: Settings,
  ): Effect.Effect<boolean, FeedError>;
  /**
   * Normalise the provider payload. Untrusted input: validate it here. Hash any
   * identifier with the supplied function instead of keeping it raw.
   */
  parse(
    body: unknown,
    context: ParseContext,
  ): Effect.Effect<ProviderEvent[], FeedError>;
}

export interface ParseContext {
  readonly hashUser: (value: string) => string;
  /** The verified request. Adapters can use provider headers for stable event ids. */
  readonly request?: FeedRequest;
}

export interface ConfigSnapshot {
  readonly provider: string;
  readonly fetchedAt: number;
  readonly hash: string;
  readonly hooks: ReadonlyArray<{
    readonly name: string;
    readonly version: string;
    readonly updatedAt: number;
  }>;
}

export interface ProviderAdapter<Settings = unknown> {
  readonly id: string;
  readonly capabilities: readonly Capability[];
  /** Params that carry a trace ID through /authorize. Empty when the provider has none. */
  authorizeParams(traceId: TraceId): Record<string, string>;
  readonly feeds?: readonly Feed<Settings>[];
  /** Pure: an exact trace ID when the event carries one, otherwise hints. */
  correlate(event: ProviderEvent, settings: Settings): Correlation;
  /** Pure: maps a provider code to a neutral outcome. */
  classify(event: ProviderEvent): { outcome?: Outcome; errorCode?: string };
  /** L4: map a hosted-page screen onto the neutral stage/method model. */
  classifyUiScreen?(screen: UiScreenInput): UiScreenClassification;
  /** L5: fetch hook versions for change tracking. */
  fetchConfig?(
    settings: Settings,
  ): Effect.Effect<ConfigSnapshot, ProviderError>;
}

export type { Attributes };
