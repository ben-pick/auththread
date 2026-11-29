import type { ProviderAdapter } from "@auththread/adapter-kit";
import { clerkBrowser } from "./browser.ts";
import {
  CLERK_FEED_PATH,
  type ClerkFeedSettings,
  ClerkFeedSettingsSchema,
  classifyClerkType,
  clerkFeed,
  parseClerkWebhook,
  verifyClerkWebhook,
} from "./feed.ts";

export const clerkAdapter: ProviderAdapter<ClerkFeedSettings> = {
  id: "clerk",
  capabilities: ["browser", "event-feed"],
  authorizeParams: (traceId) => clerkBrowser.authorizeParams(traceId),
  feeds: [clerkFeed],
  correlate: (event) =>
    event.traceId === undefined
      ? { kind: "hints", hints: event.hints }
      : { kind: "exact", traceId: event.traceId },
  classify: (event) => classifyClerkType(event.type),
};

export { clerkBrowser } from "./browser.ts";
export {
  CLERK_FEED_PATH,
  type ClerkFeedSettings,
  ClerkFeedSettingsSchema,
  classifyClerkType,
  clerkFeed,
  parseClerkWebhook,
  verifyClerkWebhook,
};
