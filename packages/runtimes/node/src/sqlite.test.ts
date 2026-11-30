import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  JourneyBuffer,
  journeyCorpus,
  runRuntimeConformance,
  Scheduler,
  SettingsStore,
  type TenantSettings,
} from "@auththread/adapter-kit";
import { type ConfigSnapshot, sealConfigSnapshot } from "@auththread/config";
import {
  parseSpanId,
  parseTraceId,
  rootSpanId,
  type Span,
  type TraceId,
  WIDE_EVENT_EVENT_NAME,
  WIDE_EVENT_SCHEMA_VERSION,
} from "@auththread/schema";
import { Stitcher, stitcherLayer } from "@auththread/stitcher";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vitest";
import { createSQLiteStore } from "./sqlite.ts";

const NOW = 1_700_000_000_000;
const TRACE = parseTraceId("f1".repeat(16));
const tenant: TenantSettings = {
  tenant: "acme",
  provider: "oidc",
  apiKeyHash: "hash",
  salt: "sqlite-test-salt",
  providerSettings: {},
};

const span = (
  traceId: TraceId,
  spanId: string,
  name: string,
  startMs: number,
  status: "unset" | "ok" = "unset",
): Span => ({
  traceId,
  spanId: parseSpanId(spanId),
  parentSpanId: rootSpanId(traceId),
  name,
  kind: "internal",
  startMs,
  durationMs: 10,
  attributes: {},
  status: { code: status },
  events: [],
});

const dir = (): string => mkdtempSync(join(tmpdir(), "auththread-sqlite-"));

const settingsLayer = Layer.succeed(SettingsStore, {
  getTenant: () => Effect.succeed(tenant),
  list: () => Effect.succeed([tenant]),
});

const stitcherOn = (
  buffer: JourneyBuffer["Service"],
  scheduler: Scheduler["Service"],
  sinks: Parameters<typeof stitcherLayer>[0]["sinks"],
) =>
  stitcherLayer({
    providers: [],
    sinks,
    quietMs: 1000,
    now: Effect.succeed(NOW),
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(JourneyBuffer, buffer),
        Layer.succeed(Scheduler, scheduler),
        settingsLayer,
      ),
    ),
  );

describe("sqlite store", () => {
  it.effect("uses WAL", () =>
    Effect.gen(function* () {
      const path = join(dir(), "state.db");
      yield* createSQLiteStore({ path, autoStart: false });

      const db = new DatabaseSync(path);
      const mode = db.prepare("PRAGMA journal_mode").get() as {
        journal_mode: string;
      };
      db.close();
      expect(mode.journal_mode).toBe("wal");
    }),
  );

  it.effect("passes runtime conformance", () =>
    Effect.gen(function* () {
      const fixture = journeyCorpus[0];
      if (fixture === undefined) throw new Error("missing fixture");

      const store = yield* createSQLiteStore({
        path: join(dir(), "state.db"),
        quietMs: fixture.quietMs,
        autoStart: false,
      });

      const report = yield* runRuntimeConformance({
        buffer: store.buffer,
        scheduler: store.scheduler,
        fixture: {
          traceId: fixture.traceId,
          otherTraceId: parseTraceId("d4".repeat(16)),
          tenant: "acme",
          spans: fixture.spans,
          nowMs: fixture.nowMs,
        },
      });

      expect(report.failures).toEqual([]);
      expect(report.ok).toBe(true);
    }),
  );

  it.effect("recovers an in-flight journey after a restart", () =>
    Effect.gen(function* () {
      const path = join(dir(), "state.db");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* createSQLiteStore({
            path,
            quietMs: 1000,
            autoStart: false,
          });
          yield* first.buffer.append(TRACE, {
            kind: "span",
            id: "span:1111111111111111",
            atMs: NOW,
            span: {
              ...span(TRACE, "1111111111111111", "auth.app.login_start", NOW),
              attributes: { "auth.tenant": "acme" },
            },
          });
          yield* first.buffer.append(TRACE, {
            kind: "span",
            id: "span:2222222222222222",
            atMs: NOW + 100,
            span: {
              ...span(
                TRACE,
                "2222222222222222",
                "auth.app.callback",
                NOW + 100,
                "ok",
              ),
              attributes: { "auth.tenant": "acme" },
            },
          });
        }),
      );

      const captured: Array<{ outcome: string }> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const second = yield* createSQLiteStore({
            path,
            quietMs: 1000,
            autoStart: false,
          });
          yield* Effect.gen(function* () {
            const stitcher = yield* Stitcher;
            yield* stitcher.runDue(NOW + 5000);
            yield* stitcher.flush;
          }).pipe(
            Effect.provide(
              stitcherOn(second.buffer, second.scheduler, [
                {
                  id: "capture",
                  accepts: ["journey"],
                  sampling: { keep: ["all"], successRate: 1 },
                  render: (journey) => ({
                    sinkId: "capture",
                    journeyId: journey.traceId,
                    wideEvent: {
                      schemaVersion: WIDE_EVENT_SCHEMA_VERSION,
                      event: WIDE_EVENT_EVENT_NAME,
                      traceId: journey.traceId,
                      spanId: journey.root.spanId,
                      kind: journey.kind,
                      outcome: journey.outcome,
                      provider: journey.provider,
                      tenant: journey.tenant,
                      startedAt: new Date(journey.startedAt).toISOString(),
                      durationMs: journey.endedAt - journey.startedAt,
                      attributes: journey.root.attributes,
                      steps: [],
                      correlationCounts: { exact: 0, inferred: 0 },
                    },
                  }),
                  write: (batch) =>
                    Effect.sync(() => {
                      if (batch.wideEvent !== undefined) {
                        captured.push({ outcome: batch.wideEvent.outcome });
                      }
                    }),
                },
              ]),
            ),
          );
        }),
      );

      expect(captured).toEqual([{ outcome: "success" }]);
    }),
  );

  it.effect("refuses to append to another tenant's trace", () =>
    Effect.gen(function* () {
      const store = yield* createSQLiteStore({
        path: join(dir(), "state.db"),
        autoStart: false,
      });

      yield* store.buffer.append(TRACE, {
        kind: "span",
        id: "span:1111111111111111",
        atMs: NOW,
        span: {
          ...span(TRACE, "1111111111111111", "auth.app.login_start", NOW),
          attributes: { "auth.tenant": "acme" },
        },
      });

      const error = yield* store.buffer
        .append(TRACE, {
          kind: "span",
          id: "span:2222222222222222",
          atMs: NOW + 1,
          span: {
            ...span(TRACE, "2222222222222222", "auth.app.callback", NOW + 1),
            attributes: { "auth.tenant": "globex" },
          },
        })
        .pipe(Effect.flip);
      expect(String(error.cause)).toContain("another tenant");
    }),
  );

  const configSnapshot = (name: string, fetchedAt: number): ConfigSnapshot =>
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

  it.effect("round-trips the latest config snapshot", () =>
    Effect.gen(function* () {
      const store = yield* createSQLiteStore({
        path: join(dir(), "state.db"),
        autoStart: false,
      });

      expect(yield* store.config.latest("acme", "auth0")).toEqual(
        Option.none(),
      );

      const first = configSnapshot("First", 1);
      yield* store.config.append("acme", "auth0", first);
      const latest = yield* store.config.latest("acme", "auth0");
      expect(Option.isSome(latest)).toBe(true);
      if (Option.isSome(latest)) expect(latest.value.hash).toBe(first.hash);

      const second = configSnapshot("Second", 2);
      yield* store.config.append("acme", "auth0", second);
      const after = yield* store.config.latest("acme", "auth0");
      if (Option.isSome(after)) expect(after.value.hash).toBe(second.hash);
    }),
  );

  it.effect("surfaces a corrupt payload instead of rebaselining", () =>
    Effect.gen(function* () {
      const path = join(dir(), "state.db");
      const store = yield* createSQLiteStore({ path, autoStart: false });
      yield* store.config.append("acme", "auth0", configSnapshot("One", 1));

      const db = new DatabaseSync(path);
      db.exec("UPDATE config_snapshots SET payload = 'not-json'");
      db.close();

      const error = yield* store.config
        .latest("acme", "auth0")
        .pipe(Effect.flip);
      expect(error.operation).toBe("latest");
    }),
  );

  it.effect("migrates an existing V1 database and records the version", () =>
    Effect.gen(function* () {
      const path = join(dir(), "state.db");
      const legacy = new DatabaseSync(path);
      legacy.exec(`
        CREATE TABLE items (
          trace_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          at_ms INTEGER NOT NULL,
          kind TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (trace_id, item_id)
        );
      `);
      legacy.close();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* createSQLiteStore({ path, autoStart: false });
          yield* store.config.append(
            "acme",
            "auth0",
            configSnapshot("Migrated", 1),
          );
          const latest = yield* store.config.latest("acme", "auth0");
          expect(Option.isSome(latest)).toBe(true);
        }),
      );

      const db = new DatabaseSync(path);
      const version = db.prepare("PRAGMA user_version").get() as {
        user_version: number;
      };
      const table = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'config_snapshots'",
        )
        .get() as { name: string } | undefined;
      db.close();
      expect(version.user_version).toBe(2);
      expect(table?.name).toBe("config_snapshots");
    }),
  );

  it.effect("keeps the ledger across a restart", () =>
    Effect.gen(function* () {
      const path = join(dir(), "state.db");
      const snapshot = configSnapshot("Persisted", 10);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* createSQLiteStore({ path, autoStart: false });
          yield* first.config.append("acme", "auth0", snapshot);
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const second = yield* createSQLiteStore({ path, autoStart: false });
          const latest = yield* second.config.latest("acme", "auth0");
          expect(Option.isSome(latest)).toBe(true);
          if (Option.isSome(latest))
            expect(latest.value.hash).toBe(snapshot.hash);
        }),
      );
    }),
  );
});
