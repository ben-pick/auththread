import type { TraceId } from "@auththread/schema";

export interface FusionAuthBrowser {
  readonly id: string;
  authorizeParams(traceId: TraceId): Record<string, string>;
}

/**
 * FusionAuth uses a standard OAuth/OIDC redirect, and the browser SDK already
 * keeps the journey together with its own state round trip, so no extra
 * authorize params are needed.
 */
export const fusionAuthBrowser: FusionAuthBrowser = {
  id: "fusionauth",
  authorizeParams: () => ({}),
};
