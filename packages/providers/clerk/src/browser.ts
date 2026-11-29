import type { TraceId } from "@auththread/schema";

export interface ClerkBrowser {
  readonly id: string;
  authorizeParams(traceId: TraceId): Record<string, string>;
}

export const clerkBrowser: ClerkBrowser = {
  id: "clerk",
  // Clerk renders its auth UI inside the app, so there is no hosted authorize
  // redirect to carry a trace parameter through.
  authorizeParams: () => ({}),
};
