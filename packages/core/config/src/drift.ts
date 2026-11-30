import { Cause, Context, Duration, Effect, Option, Schema } from "effect";
import { diffConfig } from "./diff.ts";
import {
  type ConfigSnapshot,
  ConfigSnapshotSchema,
  configDigest,
} from "./snapshot.ts";

export class ConfigStoreError extends Schema.TaggedError<ConfigStoreError>()(
  "ConfigStoreError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class ConfigStore extends Context.Service<
  ConfigStore,
  {
    latest(
      tenant: string,
      provider: string,
    ): Effect.Effect<Option.Option<ConfigSnapshot>, ConfigStoreError>;
    append(
      tenant: string,
      provider: string,
      snapshot: ConfigSnapshot,
    ): Effect.Effect<void, ConfigStoreError>;
  }
>()("auththread/config/ConfigStore") {}

export type ConfigStoreService = ConfigStore["Service"];

export interface ConfigTarget<Settings = unknown> {
  readonly tenant: string;
  readonly provider: string;
  readonly settings: Settings;
}

export interface ConfigSource<Settings = unknown> {
  readonly id: string;
  fetchConfig?(settings: Settings): Effect.Effect<ConfigSnapshot, unknown>;
}

export interface ConfigDrift {
  readonly tenant: string;
  readonly provider: string;
  readonly before: ConfigSnapshot;
  readonly after: ConfigSnapshot;
  readonly changes: ReturnType<typeof diffConfig>;
}

export interface ConfigBaseline {
  readonly tenant: string;
  readonly provider: string;
  readonly hash: string;
}

export interface ConfigDriftFailure {
  readonly tenant: string;
  readonly provider: string;
  readonly operation: "fetch" | "read" | "write" | "report";
  readonly error: unknown;
}

export interface ConfigDriftRun {
  readonly checked: number;
  readonly skipped: number;
  readonly baselined: number;
  readonly drifted: number;
  readonly failed: number;
}

export interface ConfigDriftOptions<Settings> {
  readonly targets: readonly ConfigTarget<Settings>[];
  readonly sources: readonly ConfigSource<Settings>[];
  /** Budget for each provider, store and callback operation. */
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly onDrift: (drift: ConfigDrift) => Effect.Effect<void, unknown>;
  readonly onBaseline?: (
    baseline: ConfigBaseline,
  ) => Effect.Effect<void, unknown>;
  readonly onError?: (
    failure: ConfigDriftFailure,
  ) => Effect.Effect<void, unknown>;
}

type Outcome = "unchanged" | "skipped" | "baselined" | "drifted" | "failed";

const keyOf = (tenant: string, provider: string): string =>
  JSON.stringify([tenant, provider]);

export const checkConfigDrift = <Settings>(
  options: ConfigDriftOptions<Settings>,
): Effect.Effect<ConfigDriftRun, never, ConfigStore> =>
  Effect.gen(function* () {
    const store = yield* ConfigStore;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const budget = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.timeout(effect, Duration.millis(timeoutMs));
    const sources = new Map(
      options.sources.map((source) => [source.id, source]),
    );

    const counts = new Map<string, number>();
    for (const target of options.targets) {
      const key = keyOf(target.tenant, target.provider);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const reportFailure = (
      failure: ConfigDriftFailure,
    ): Effect.Effect<Outcome> =>
      Effect.gen(function* () {
        const onError = options.onError;
        if (onError !== undefined) {
          yield* budget(Effect.suspend(() => onError(failure))).pipe(
            Effect.catchCause(() => Effect.void),
          );
        }
        return "failed" as const;
      });

    const checkOne = (
      target: ConfigTarget<Settings>,
    ): Effect.Effect<Outcome, never, ConfigStore> =>
      Effect.gen(function* () {
        if ((counts.get(keyOf(target.tenant, target.provider)) ?? 0) > 1) {
          return yield* reportFailure({
            tenant: target.tenant,
            provider: target.provider,
            operation: "fetch",
            error: new Error(
              `duplicate config target ${target.tenant}/${target.provider}`,
            ),
          });
        }

        const source = sources.get(target.provider);
        if (source === undefined) {
          return yield* reportFailure({
            tenant: target.tenant,
            provider: target.provider,
            operation: "fetch",
            error: new Error(`unknown config provider ${target.provider}`),
          });
        }
        if (source.fetchConfig === undefined) return "skipped" as const;

        const fetched = yield* Effect.suspend(() =>
          // The thunk runs inside Effect.suspend so a synchronous throw becomes
          // a per-target defect instead of aborting the run.
          source.fetchConfig === undefined
            ? Effect.succeed(Option.none<ConfigSnapshot>())
            : source.fetchConfig(target.settings).pipe(
                Effect.timeout(Duration.millis(timeoutMs)),
                Effect.map((value) => Option.some(value)),
              ),
        ).pipe(
          Effect.catchCause((cause) =>
            reportFailure({
              tenant: target.tenant,
              provider: target.provider,
              operation: "fetch",
              error: Cause.squash(cause),
            }).pipe(Effect.as(Option.none<ConfigSnapshot>())),
          ),
        );
        if (Option.isNone(fetched)) return "failed" as const;

        const decodedSnapshot = Schema.decodeUnknownResult(
          ConfigSnapshotSchema,
        )(fetched.value);
        if (decodedSnapshot._tag === "Failure") {
          return yield* reportFailure({
            tenant: target.tenant,
            provider: target.provider,
            operation: "fetch",
            error: new Error(
              `invalid config snapshot: ${decodedSnapshot.failure.message}`,
            ),
          });
        }
        const snapshot = decodedSnapshot.success;

        if (snapshot.provider !== source.id) {
          return yield* reportFailure({
            tenant: target.tenant,
            provider: target.provider,
            operation: "fetch",
            error: new Error(
              `snapshot provider ${snapshot.provider} does not match source ${source.id}`,
            ),
          });
        }

        // A hash that covers only part of the snapshot would hide changes.
        if (
          !/^[0-9a-f]{64}$/.test(snapshot.hash) ||
          snapshot.hash !== configDigest(snapshot)
        ) {
          return yield* reportFailure({
            tenant: target.tenant,
            provider: target.provider,
            operation: "fetch",
            error: new Error("snapshot hash does not match its content"),
          });
        }

        const readResult = yield* budget(
          Effect.suspend(() => store.latest(target.tenant, target.provider)),
        ).pipe(
          Effect.map((value) => ({ _tag: "ok" as const, value })),
          Effect.catchCause((cause) =>
            reportFailure({
              tenant: target.tenant,
              provider: target.provider,
              operation: "read",
              error: Cause.squash(cause),
            }).pipe(Effect.as({ _tag: "error" as const })),
          ),
        );

        if (readResult._tag === "error") return "failed" as const;
        const previous = readResult.value;

        if (Option.isNone(previous)) {
          const appended = yield* budget(
            Effect.suspend(() =>
              store.append(target.tenant, target.provider, snapshot),
            ),
          ).pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              reportFailure({
                tenant: target.tenant,
                provider: target.provider,
                operation: "write",
                error: Cause.squash(cause),
              }).pipe(Effect.as(false)),
            ),
          );
          if (!appended) return "failed" as const;
          const onBaseline = options.onBaseline;
          if (onBaseline !== undefined) {
            const reported = yield* budget(
              Effect.suspend(() =>
                onBaseline({
                  tenant: target.tenant,
                  provider: target.provider,
                  hash: snapshot.hash,
                }),
              ),
            ).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                reportFailure({
                  tenant: target.tenant,
                  provider: target.provider,
                  operation: "report",
                  error: Cause.squash(cause),
                }).pipe(Effect.as(false)),
              ),
            );
            if (!reported) return "failed" as const;
          }
          return "baselined" as const;
        }

        const before = previous.value;
        if (before.hash !== configDigest(before)) {
          return yield* reportFailure({
            tenant: target.tenant,
            provider: target.provider,
            operation: "read",
            error: new Error("stored snapshot hash does not match its content"),
          });
        }
        if (
          before.provider !== snapshot.provider ||
          before.version !== snapshot.version
        ) {
          return yield* reportFailure({
            tenant: target.tenant,
            provider: target.provider,
            operation: "read",
            error: new Error(
              `stored snapshot ${before.version}/${before.provider} cannot be compared with ${snapshot.version}/${snapshot.provider}`,
            ),
          });
        }

        const changes =
          before.hash === snapshot.hash ? [] : diffConfig(before, snapshot);
        if (changes.length === 0) return "unchanged" as const;

        const drift: ConfigDrift = {
          tenant: target.tenant,
          provider: target.provider,
          before,
          after: snapshot,
          changes,
        };

        // At-least-once: notify before the append. A crash or a rejected
        // callback re-alerts next run; a lost alert is worse than a duplicate.
        const reported = yield* budget(
          Effect.suspend(() => options.onDrift(drift)),
        ).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            reportFailure({
              tenant: target.tenant,
              provider: target.provider,
              operation: "report",
              error: Cause.squash(cause),
            }).pipe(Effect.as(false)),
          ),
        );
        if (!reported) return "failed" as const;

        const appended = yield* budget(
          Effect.suspend(() =>
            store.append(target.tenant, target.provider, snapshot),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            reportFailure({
              tenant: target.tenant,
              provider: target.provider,
              operation: "write",
              error: Cause.squash(cause),
            }).pipe(Effect.as(false)),
          ),
        );
        if (!appended) return "failed" as const;
        return "drifted" as const;
      });

    const outcomes = yield* Effect.forEach(options.targets, checkOne, {
      concurrency: options.concurrency ?? 1,
    });

    const run: {
      checked: number;
      skipped: number;
      baselined: number;
      drifted: number;
      failed: number;
    } = {
      checked: options.targets.length,
      skipped: 0,
      baselined: 0,
      drifted: 0,
      failed: 0,
    };
    for (const outcome of outcomes) {
      if (outcome !== "unchanged") run[outcome] += 1;
    }
    return run;
  });
