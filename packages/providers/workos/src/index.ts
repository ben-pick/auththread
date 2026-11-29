import type { ProviderAdapter } from "@auththread/adapter-kit";
import type { ProviderEvent } from "@auththread/schema";
import { workosBrowser } from "./browser.ts";
import {
  classifyWorkOsType,
  type WorkOsFeedSettings,
  workosFeed,
} from "./feed.ts";

export { workosBrowser } from "./browser.ts";
export {
  classifyWorkOsType,
  parseWorkOsWebhook,
  verifyWorkOsWebhook,
  WORKOS_FEED_PATH,
  type WorkOsFeedSettings,
  WorkOsFeedSettingsSchema,
  workosFeed,
} from "./feed.ts";

const classify = (event: ProviderEvent) =>
  classifyWorkOsType(event.type, event);

export const workosAdapter: ProviderAdapter<WorkOsFeedSettings> = {
  id: "workos",
  capabilities: ["browser", "event-feed"],
  authorizeParams: (traceId) => workosBrowser.authorizeParams(traceId),
  feeds: [workosFeed],
  correlate: (event) =>
    event.traceId === undefined
      ? { kind: "hints", hints: event.hints }
      : { kind: "exact", traceId: event.traceId },
  classify,
};
