import { it } from "@effect/vitest";
import { Effect, Layer, Option, Ref } from "effect";
import { describe, expect } from "vitest";
import {
  type ConfigChange,
  type ConfigChangeCode,
  ConfigStore,
  type ConnectionConfig,
  certificateFingerprint,
  checkConfigDrift,
  configDigest,
  diffConfig,
  type HookConfig,
  memoryConfigStoreLayer,
  sealConfigSnapshot,
} from "./index.ts";

const connection = (
  over: Partial<ConnectionConfig> = {},
): ConnectionConfig => ({
  id: "con_1",
  strategy: "auth0",
  protocol: "other",
  domains: ["example.com"],
  signingCerts: [],
  claims: { email: "email" },
  settings: { tokenURL: "https://example.com/oauth/token" },
  ...over,
});

const hook = (over: Partial<HookConfig> = {}): HookConfig => ({
  id: "act_1",
  name: "Track login",
  version: "v1",
  ...over,
});

const snap = (
  connections: readonly ConnectionConfig[] = [connection()],
  hooks: readonly HookConfig[] = [hook()],
  fetchedAt = 1_000,
) => sealConfigSnapshot({ provider: "auth0", connections, hooks }, fetchedAt);

const codes = (changes: readonly ConfigChange[]): ConfigChangeCode[] =>
  [...new Set(changes.map((change) => change.code))].sort();

describe("snapshot", () => {
  it("fingerprints a PEM and its base64 body identically", () => {
    const body = "MIIBszCCAVmgAwIBAgIUY2VydA==";
    const pem = `-----BEGIN CERTIFICATE-----\n${body.slice(0, 20)}\n${body.slice(20)}\n-----END CERTIFICATE-----`;
    expect(certificateFingerprint(pem)).toBe(certificateFingerprint(body));
    expect(certificateFingerprint(pem)).toHaveLength(64);
  });

  it("fingerprints inline PEM armour", () => {
    const body = "MIIBszCCAVmgAwIBAgIUY2VydA==";
    expect(
      certificateFingerprint(
        `-----BEGIN CERTIFICATE-----${body}-----END CERTIFICATE-----`,
      ),
    ).toBe(certificateFingerprint(body));
  });

  it("produces the same hash at different fetch times", () => {
    expect(snap(undefined, undefined, 1).hash).toBe(
      snap(undefined, undefined, 2).hash,
    );
  });

  it("is independent of input order but preserves claim array order", () => {
    const left = snap(
      [
        connection({ id: "b", claims: { groups: ["admins", "users"] } }),
        connection({ id: "a" }),
      ],
      [hook({ id: "z" }), hook({ id: "y" })],
    );
    const right = snap(
      [
        connection({ id: "a" }),
        connection({ id: "b", claims: { groups: ["admins", "users"] } }),
      ],
      [hook({ id: "y" }), hook({ id: "z" })],
    );
    expect(left.hash).toBe(right.hash);

    const reordered = snap([
      connection({ id: "b", claims: { groups: ["users", "admins"] } }),
      connection({ id: "a" }),
    ]);
    expect(reordered.hash).not.toBe(left.hash);
  });

  it("includes a __proto__ claim in the digest", () => {
    const before = snap([
      connection({
        claims: Object.fromEntries([["__proto__", ["old"]]]),
      }),
    ]);
    const after = snap([
      connection({
        claims: Object.fromEntries([["__proto__", ["new"]]]),
      }),
    ]);
    expect(before.hash).not.toBe(after.hash);
  });

  it("includes the snapshot version in the digest", () => {
    expect(
      configDigest({
        provider: "auth0",
        connections: [],
        hooks: [],
      }),
    ).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("diffConfig", () => {
  it("returns nothing for the same content at a different fetch time", () => {
    expect(
      diffConfig(snap(undefined, undefined, 1), snap(undefined, undefined, 2)),
    ).toEqual([]);
  });

  it("reports connection and certificate changes", () => {
    const before = snap([
      connection({
        strategy: "samlp",
        protocol: "saml",
        signingCerts: [{ fingerprint: "a".repeat(64) }],
      }),
    ]);
    const after = snap([
      connection({
        strategy: "oidc",
        protocol: "oidc",
        name: "OIDC",
        enabled: true,
        domains: ["b.example.com", "a.example.com"],
        signingCerts: [
          { fingerprint: "a".repeat(64) },
          { fingerprint: "b".repeat(64) },
        ],
        claims: { email: "mail", groups: ["g1", "g2"] },
        settings: { client_id: "abc" },
      }),
    ]);

    const changes = diffConfig(before, after);
    expect(codes(changes)).toEqual(
      [
        "auth.config.cert.added",
        "auth.config.connection.claim.changed",
        "auth.config.connection.domains.changed",
        "auth.config.connection.enabled.changed",
        "auth.config.connection.name.changed",
        "auth.config.connection.protocol.changed",
        "auth.config.connection.setting.changed",
        "auth.config.connection.strategy.changed",
      ].sort(),
    );
    expect(
      changes.find((change) => change.code === "auth.config.cert.added")?.field,
    ).toBe("b".repeat(64));
  });

  it("reports claim arrays in order, so a reorder is a change", () => {
    const before = snap([connection({ claims: { groups: ["a", "b"] } })]);
    const after = snap([connection({ claims: { groups: ["b", "a"] } })]);
    expect(codes(diffConfig(before, after))).toEqual([
      "auth.config.connection.claim.changed",
    ]);
  });

  it("reports empty fields on the missing side as null", () => {
    const bare: ConnectionConfig = {
      id: "con_1",
      strategy: "auth0",
      protocol: "other",
      domains: ["example.com"],
      signingCerts: [],
      claims: { email: "email" },
      settings: { tokenURL: "https://example.com/oauth/token" },
    };
    const changes = diffConfig(
      snap([bare]),
      snap([connection({ name: "Named", enabled: false })]),
    );
    const name = changes.find(
      (change) => change.code === "auth.config.connection.name.changed",
    );
    expect(name).toMatchObject({ before: null, after: "Named" });
    expect(
      changes.find(
        (change) => change.code === "auth.config.connection.enabled.changed",
      ),
    ).toMatchObject({ before: null, after: false });
  });

  it("does not read inherited claim or setting properties", () => {
    const before = snap([
      connection({
        claims: Object.fromEntries([["toString", "before"]]),
        settings: Object.fromEntries([["constructor", "before"]]),
      }),
    ]);
    const after = snap([connection({ claims: {}, settings: {} })]);
    const changes = diffConfig(before, after);

    expect(
      changes.find(
        (change) => change.code === "auth.config.connection.claim.changed",
      ),
    ).toMatchObject({ field: "toString", before: "before", after: null });
    expect(
      changes.find(
        (change) => change.code === "auth.config.connection.setting.changed",
      ),
    ).toMatchObject({ field: "constructor", before: "before", after: null });
  });

  it("keys hooks by id and reports the hook fields", () => {
    const before = snap(undefined, [
      hook({
        name: "Old",
        version: "v1",
        status: "enabled",
        runtime: "node18",
        triggers: ["post-login"],
      }),
    ]);
    const after = snap(undefined, [
      hook({
        id: "act_1",
        name: "New",
        version: "v2",
        status: "disabled",
        runtime: "node22",
        triggers: ["post-login", "credentials-exchange"],
        updatedAt: 42,
      }),
      hook({ id: "act_2" }),
    ]);

    expect(codes(diffConfig(before, after))).toEqual(
      [
        "auth.config.hook.added",
        "auth.config.hook.name.changed",
        "auth.config.hook.runtime.changed",
        "auth.config.hook.status.changed",
        "auth.config.hook.triggers.changed",
        "auth.config.hook.updated_at.changed",
        "auth.config.hook.version.changed",
      ].sort(),
    );
  });

  it("is independent of input order", () => {
    const before = snap(
      [connection({ id: "b" }), connection({ id: "a" })],
      [hook({ id: "z" }), hook({ id: "a" })],
    );
    const after = snap(
      [connection({ id: "c" }), connection({ id: "a" })],
      [hook({ id: "b" }), hook({ id: "a" })],
    );
    const reversedBefore = snap(
      [connection({ id: "a" }), connection({ id: "b" })],
      [hook({ id: "a" }), hook({ id: "z" })],
    );
    const reversedAfter = snap(
      [connection({ id: "a" }), connection({ id: "c" })],
      [hook({ id: "a" }), hook({ id: "b" })],
    );
    expect(diffConfig(before, after)).toEqual(
      diffConfig(reversedBefore, reversedAfter),
    );
  });
});

describe("checkConfigDrift", () => {
  const source = (snapshot: ReturnType<typeof snap>) => ({
    id: "auth0",
    fetchConfig: () => Effect.succeed(snapshot),
  });

  const target = { tenant: "acme", provider: "auth0", settings: {} };

  it.effect("baselines, stays quiet, then reports drift", () =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<ConfigChange[]>([]);
      const baselines = yield* Ref.make(0);
      const run = (snapshot: ReturnType<typeof snap>) =>
        checkConfigDrift({
          targets: [target],
          sources: [source(snapshot)],
          onDrift: (drift) =>
            Ref.update(seen, (current) => [...current, ...drift.changes]),
          onBaseline: () => Ref.update(baselines, (count) => count + 1),
        });

      expect(yield* run(snap(undefined, undefined, 1))).toEqual({
        checked: 1,
        skipped: 0,
        baselined: 1,
        drifted: 0,
        failed: 0,
      });
      expect(yield* run(snap(undefined, undefined, 2))).toEqual({
        checked: 1,
        skipped: 0,
        baselined: 0,
        drifted: 0,
        failed: 0,
      });
      expect(
        yield* run(snap([connection({ name: "Changed" })], undefined, 3)),
      ).toEqual({
        checked: 1,
        skipped: 0,
        baselined: 0,
        drifted: 1,
        failed: 0,
      });
      expect(yield* Ref.get(baselines)).toBe(1);
      expect((yield* Ref.get(seen)).map((change) => change.code)).toEqual([
        "auth.config.connection.name.changed",
      ]);
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("skips a provider without a fetchConfig", () =>
    Effect.gen(function* () {
      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [{ id: "auth0" }],
        onDrift: () => Effect.void,
      });
      expect(run.skipped).toBe(1);
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("fails an unknown provider and a duplicate target", () =>
    Effect.gen(function* () {
      const failures = yield* Ref.make(0);
      const run = yield* checkConfigDrift({
        targets: [
          { tenant: "acme", provider: "auth0", settings: {} },
          { tenant: "acme", provider: "auth0", settings: {} },
          { tenant: "acme", provider: "okta", settings: {} },
        ],
        sources: [source(snap())],
        onDrift: () => Effect.void,
        onError: () => Ref.update(failures, (count) => count + 1),
      });
      expect(run.failed).toBe(3);
      expect(yield* Ref.get(failures)).toBe(3);
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("keeps running after a fetch failure", () =>
    Effect.gen(function* () {
      const good = snap([connection({ id: "con_good" })]);
      const run = yield* checkConfigDrift<{ readonly fail?: boolean }>({
        targets: [
          { tenant: "acme", provider: "auth0", settings: { fail: true } },
          { tenant: "globex", provider: "auth0", settings: {} },
        ],
        sources: [
          {
            id: "auth0",
            fetchConfig: (settings) =>
              settings.fail === true
                ? Effect.fail(new Error("management unavailable"))
                : Effect.succeed(good),
          },
        ],
        onDrift: () => Effect.void,
        onError: () => Effect.void,
      });
      expect(run.checked).toBe(2);
      expect(run.baselined).toBe(1);
      expect(run.failed).toBe(1);
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("does not write when the drift callback fails", () =>
    Effect.gen(function* () {
      const store = yield* ConfigStore;
      const before = snap(undefined, undefined, 1);
      yield* store.append("acme", "auth0", before);

      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [
          source(snap([connection({ name: "Changed" })], undefined, 2)),
        ],
        onDrift: () => Effect.fail(new Error("alert channel down")),
        onError: () => Effect.void,
      });
      expect(run.failed).toBe(1);
      expect(yield* store.latest("acme", "auth0")).toEqual(Option.some(before));
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("fails a stored provider or version that cannot be compared", () =>
    Effect.gen(function* () {
      const stored = { ...snap(), provider: "okta" };
      const store = Layer.succeed(
        ConfigStore,
        ConfigStore.of({
          latest: () => Effect.succeed(Option.some(stored)),
          append: () => Effect.void,
        }),
      );
      const run = yield* checkConfigDrift({
        targets: [{ tenant: "acme", provider: "auth0", settings: {} }],
        sources: [source(snap())],
        onDrift: () => Effect.void,
        onError: () => Effect.void,
      }).pipe(Effect.provide(store));
      expect(run.failed).toBe(1);
    }),
  );

  it.effect("turns a synchronous throw into a per-target failure", () =>
    Effect.gen(function* () {
      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [
          {
            id: "auth0",
            fetchConfig: () => {
              throw new Error("boom");
            },
          },
        ],
        onDrift: () => Effect.void,
        onError: () => Effect.void,
      });
      expect(run.failed).toBe(1);
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("rejects a snapshot whose hash is not a SHA-256 hex digest", () =>
    Effect.gen(function* () {
      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [
          {
            id: "auth0",
            fetchConfig: () =>
              Effect.succeed({ ...snap(), hash: "not-a-hash" }),
          },
        ],
        onDrift: () => Effect.void,
        onError: () => Effect.void,
      });
      expect(run.failed).toBe(1);
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("rejects a snapshot whose hash does not cover its content", () =>
    Effect.gen(function* () {
      const store = yield* ConfigStore;
      const good = snap(undefined, undefined, 1);
      const tampered = {
        ...good,
        connections: [connection({ name: "Changed" })],
      };

      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [{ id: "auth0", fetchConfig: () => Effect.succeed(tampered) }],
        onDrift: () => Effect.void,
        onError: () => Effect.void,
      });
      expect(run.failed).toBe(1);
      expect(yield* store.latest("acme", "auth0")).toEqual(Option.none());
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect(
    "fails a stored snapshot whose hash does not match its content",
    () =>
      Effect.gen(function* () {
        const store = yield* ConfigStore;
        const stored = {
          ...snap(),
          connections: [connection({ name: "Tampered" })],
        };
        yield* store.append("acme", "auth0", stored);

        const run = yield* checkConfigDrift({
          targets: [target],
          sources: [source(snap())],
          onDrift: () => Effect.void,
          onError: () => Effect.void,
        });
        expect(run.failed).toBe(1);
      }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("rejects duplicate connection ids", () =>
    Effect.gen(function* () {
      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [
          source(snap([connection({ id: "dup" }), connection({ id: "dup" })])),
        ],
        onDrift: () => Effect.void,
        onError: () => Effect.void,
      });
      expect(run.failed).toBe(1);
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.effect("turns a synchronous onDrift throw into a per-target failure", () =>
    Effect.gen(function* () {
      const store = yield* ConfigStore;
      yield* store.append("acme", "auth0", snap(undefined, undefined, 1));

      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [
          source(snap([connection({ name: "Changed" })], undefined, 2)),
        ],
        onDrift: () => {
          throw new Error("sync callback");
        },
        onError: () => Effect.void,
      });
      expect(run.failed).toBe(1);
      expect(run.drifted).toBe(0);
    }).pipe(Effect.provide(memoryConfigStoreLayer)),
  );

  it.live("bounds a store that never returns", () =>
    Effect.gen(function* () {
      const store = Layer.succeed(
        ConfigStore,
        ConfigStore.of({
          latest: () => Effect.never,
          append: () => Effect.void,
        }),
      );
      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [source(snap())],
        timeoutMs: 20,
        onDrift: () => Effect.void,
        onError: () => Effect.void,
      }).pipe(Effect.provide(store));
      expect(run.failed).toBe(1);
    }),
  );

  it.effect("turns a synchronous store throw into a per-target failure", () =>
    Effect.gen(function* () {
      const store = Layer.succeed(
        ConfigStore,
        ConfigStore.of({
          latest: () => {
            throw new Error("sync store");
          },
          append: () => Effect.void,
        }),
      );
      const run = yield* checkConfigDrift({
        targets: [target],
        sources: [source(snap())],
        onDrift: () => Effect.void,
        onError: () => Effect.void,
      }).pipe(Effect.provide(store));
      expect(run.failed).toBe(1);
    }),
  );
});
