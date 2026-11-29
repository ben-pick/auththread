import {
  staticSettingsLayer,
  type TenantSettings,
} from "@auththread/adapter-kit";
import {
  type ConfigDrift,
  type ConfigSnapshot,
  memoryConfigStoreLayer,
  sealConfigSnapshot,
} from "@auththread/config";
import { it } from "@effect/vitest";
import { Duration, Effect, Layer, Ref } from "effect";
import { describe, expect } from "vitest";
import { configDriftJobLayer, runConfigDrift } from "./drift.ts";

const tenant: TenantSettings = {
  tenant: "acme",
  provider: "auth0",
  apiKeyHash: "hash",
  salt: "salt-salt",
  providerSettings: {},
};

const snapshot = (name: string, fetchedAt: number): ConfigSnapshot =>
  sealConfigSnapshot(
    {
      provider: "auth0",
      connections: [
        {
          id: "con_1",
          name,
          strategy: "auth0",
          protocol: "other",
          domains: [],
          signingCerts: [],
          claims: {},
          settings: {},
        },
      ],
      hooks: [],
    },
    fetchedAt,
  );

const resources = Layer.merge(
  staticSettingsLayer([tenant]),
  memoryConfigStoreLayer,
);

describe("runConfigDrift", () => {
  it.effect("baselines, ignores an unchanged hash, then reports drift", () =>
    Effect.gen(function* () {
      const current = yield* Ref.make(snapshot("First", 1));
      const seen = yield* Ref.make<ConfigDrift[]>([]);
      const provider = {
        id: "auth0",
        fetchConfig: () => Ref.get(current),
      };
      const run = () =>
        runConfigDrift({
          providers: [provider],
          intervalMs: 60_000,
          onDrift: (drift) => Ref.update(seen, (all) => [...all, drift]),
        });

      expect((yield* run()).baselined).toBe(1);
      expect((yield* run()).drifted).toBe(0);

      yield* Ref.set(current, snapshot("Changed", 2));
      expect((yield* run()).drifted).toBe(1);
      expect(
        (yield* Ref.get(seen))[0]?.changes.map((change) => change.code),
      ).toEqual(["auth.config.connection.name.changed"]);
    }).pipe(Effect.provide(resources)),
  );

  it.effect("reports a fetch failure without ending the run", () =>
    Effect.gen(function* () {
      const run = yield* runConfigDrift({
        providers: [
          {
            id: "auth0",
            fetchConfig: () => Effect.fail(new Error("management unavailable")),
          },
        ],
        intervalMs: 60_000,
        onError: () => Effect.void,
      });
      expect(run.failed).toBe(1);
      expect(run.baselined).toBe(0);
    }).pipe(Effect.provide(resources)),
  );
});

describe("configDriftJobLayer", () => {
  it.live("runs immediately and stops when its scope closes", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const job = configDriftJobLayer({
        providers: [
          {
            id: "auth0",
            fetchConfig: () =>
              Ref.update(calls, (count) => count + 1).pipe(
                Effect.as(snapshot("Same", 1)),
              ),
          },
        ],
        intervalMs: 20,
        runOnStart: true,
        onError: () => Effect.void,
      }).pipe(Layer.provide(resources));

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(job);
          yield* Effect.sleep(Duration.millis(80));
        }),
      );

      const afterClose = yield* Ref.get(calls);
      expect(afterClose).toBeGreaterThan(1);
      yield* Effect.sleep(Duration.millis(60));
      expect(yield* Ref.get(calls)).toBe(afterClose);
    }),
  );

  it.live("does not block layer construction on a slow first run", () =>
    Effect.gen(function* () {
      const job = configDriftJobLayer({
        providers: [{ id: "auth0", fetchConfig: () => Effect.never }],
        intervalMs: 60_000,
        timeoutMs: 60_000,
        runOnStart: true,
        onError: () => Effect.void,
      }).pipe(Layer.provide(resources));

      const built = yield* Effect.scoped(
        Layer.build(job).pipe(
          Effect.timeout(Duration.millis(200)),
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        ),
      );
      expect(built).toBe(true);
    }),
  );
});
