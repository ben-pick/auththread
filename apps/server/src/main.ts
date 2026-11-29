import { auth0Adapter } from "@auththread/auth0";
import { oidcAdapter } from "@auththread/oidc";
import {
  type ConfigDrift,
  type ConfigDriftFailure,
  memoryBufferLayer,
  memoryConfigStoreLayer,
  memorySchedulerLayer,
  stitcherLayer,
} from "@auththread/sdk";
import {
  configDriftJobLayer,
  fileSettingsLayer,
  nodeServerLayer,
  sqliteStoreLayer,
} from "@auththread/sdk/node";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { loadServerConfig } from "./config.ts";
import { createSinks } from "./sinks.ts";

const onDrift = (drift: ConfigDrift): Effect.Effect<void> =>
  Effect.logInfo(
    JSON.stringify({
      message: "auththread config drift",
      tenant: drift.tenant,
      provider: drift.provider,
      changes: drift.changes.map((change) => ({
        code: change.code,
        target: change.target,
        ...(change.field === undefined ? {} : { field: change.field }),
      })),
    }),
  );

const onDriftError = (failure: ConfigDriftFailure): Effect.Effect<void> =>
  Effect.logError(
    JSON.stringify({
      message: "auththread config drift failed",
      tenant: failure.tenant,
      provider: failure.provider,
      operation: failure.operation,
      error:
        failure.error instanceof Error
          ? failure.error.message
          : String(failure.error),
    }),
  );

const program = Effect.gen(function* () {
  const config = yield* loadServerConfig;
  const providers = [oidcAdapter, auth0Adapter];

  const stores =
    config.storage.type === "sqlite"
      ? sqliteStoreLayer({
          path: config.storage.path,
          ...(config.quietMs === undefined ? {} : { quietMs: config.quietMs }),
        })
      : Layer.mergeAll(
          memoryBufferLayer,
          memorySchedulerLayer,
          memoryConfigStoreLayer,
        );

  const stitcher = stitcherLayer({
    providers,
    sinks: createSinks(config),
    ...(config.quietMs === undefined ? {} : { quietMs: config.quietMs }),
    ...(config.correlationWindowMs === undefined
      ? {}
      : { correlationWindowMs: config.correlationWindowMs }),
    ...(config.ttlMs === undefined ? {} : { ttlMs: config.ttlMs }),
    onError: (error) => Effect.logError("auththread", error),
  });

  const drift =
    config.drift === undefined
      ? Layer.empty
      : configDriftJobLayer({
          providers,
          intervalMs: config.drift.intervalMs,
          timeoutMs: config.drift.timeoutMs,
          onDrift,
          onError: onDriftError,
        });

  const app = nodeServerLayer({ port: config.port }).pipe(
    Layer.provide(Layer.merge(stitcher, drift)),
  );

  return yield* Layer.launch(
    app.pipe(
      Layer.provide(stores),
      Layer.provide(fileSettingsLayer(config.configPath)),
    ),
  );
}).pipe(Effect.provide(NodeServices.layer));

NodeRuntime.runMain(program);
