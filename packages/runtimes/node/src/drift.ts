import { type SettingsError, SettingsStore } from "@auththread/adapter-kit";
import {
  type ConfigBaseline,
  type ConfigDrift,
  type ConfigDriftFailure,
  type ConfigDriftRun,
  type ConfigSource,
  type ConfigStore,
  type ConfigTarget,
  checkConfigDrift,
} from "@auththread/config";
import { Cause, Duration, Effect, Layer } from "effect";

export interface ConfigDriftJobOptions {
  readonly providers: readonly ConfigSource<unknown>[];
  readonly intervalMs: number;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly runOnStart?: boolean;
  readonly onDrift?: (drift: ConfigDrift) => Effect.Effect<void, unknown>;
  readonly onBaseline?: (
    baseline: ConfigBaseline,
  ) => Effect.Effect<void, unknown>;
  readonly onError?: (
    failure: ConfigDriftFailure,
  ) => Effect.Effect<void, unknown>;
}

const defaultOnDrift = (drift: ConfigDrift): Effect.Effect<void> =>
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

const defaultOnError = (failure: ConfigDriftFailure): Effect.Effect<void> =>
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

export const runConfigDrift = (
  options: ConfigDriftJobOptions,
): Effect.Effect<ConfigDriftRun, SettingsError, SettingsStore | ConfigStore> =>
  Effect.gen(function* () {
    const settings = yield* SettingsStore;
    const tenants = yield* settings.list();
    const targets: ConfigTarget[] = tenants.map((tenant) => ({
      tenant: tenant.tenant,
      provider: tenant.provider,
      settings: tenant.providerSettings,
    }));

    return yield* checkConfigDrift({
      targets,
      sources: options.providers,
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
      ...(options.concurrency === undefined
        ? {}
        : { concurrency: options.concurrency }),
      onDrift: options.onDrift ?? defaultOnDrift,
      ...(options.onBaseline === undefined
        ? {}
        : { onBaseline: options.onBaseline }),
      onError: options.onError ?? defaultOnError,
    });
  });

const reportJobFailure = (cause: Cause.Cause<unknown>): Effect.Effect<void> =>
  Effect.logError(
    JSON.stringify({
      message: "auththread config drift job failed",
      error: String(Cause.squash(cause)),
    }),
  );

/** Scoped loop. The layer owns the fork, so scope teardown stops the job. */
export const configDriftJobLayer = (
  options: ConfigDriftJobOptions,
): Layer.Layer<never, never, SettingsStore | ConfigStore> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const execute = runConfigDrift(options).pipe(
        Effect.catchCause(reportJobFailure),
      );

      // Fork the first run too. A slow provider must not delay the HTTP server.
      yield* Effect.andThen(
        options.runOnStart === false ? Effect.void : execute,
        Effect.forever(
          Effect.andThen(
            Effect.sleep(Duration.millis(options.intervalMs)),
            execute,
          ),
        ),
      ).pipe(Effect.forkScoped);
    }),
  );
