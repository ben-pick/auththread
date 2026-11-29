import type { ProviderAdapter } from "@auththread/adapter-kit";
import { fusionAuthBrowser } from "./browser.ts";
import {
  classifyFusionAuthType,
  type FusionAuthFeedSettings,
  fusionAuthFeed,
} from "./feed.ts";

export const fusionAuthAdapter: ProviderAdapter<FusionAuthFeedSettings> = {
  id: "fusionauth",
  capabilities: ["browser", "event-feed"],
  authorizeParams: (traceId) => fusionAuthBrowser.authorizeParams(traceId),
  feeds: [fusionAuthFeed],
  correlate: (event) =>
    event.traceId === undefined
      ? { kind: "hints", hints: event.hints }
      : { kind: "exact", traceId: event.traceId },
  classify: (event) => classifyFusionAuthType(event.type, event),
};

export type { FusionAuthBrowser } from "./browser.ts";
export { fusionAuthBrowser } from "./browser.ts";
export type { FusionAuthFeedSettings } from "./feed.ts";
export {
  classifyFusionAuthType,
  FUSIONAUTH_FEED_PATH,
  FUSIONAUTH_FEED_SECRET_HEADER,
  FUSIONAUTH_SIGNATURE_HEADER,
  FusionAuthFeedSettingsSchema,
  fusionAuthFeed,
  parseFusionAuthWebhook,
  verifyFusionAuthWebhook,
} from "./feed.ts";
