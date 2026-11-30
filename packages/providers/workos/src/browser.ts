import type { TraceId } from "@auththread/schema";

export interface WorkosBrowser {
  readonly id: string;
  authorizeParams(traceId: TraceId): Record<string, string>;
}

/**
 * WorkOS AuthKit is a hosted redirect flow, but the browser SDK already keys the
 * journey on its own state round trip, so no extra authorize param is needed.
 */
export const workosBrowser: WorkosBrowser = {
  id: "workos",
  authorizeParams: () => ({}),
};
