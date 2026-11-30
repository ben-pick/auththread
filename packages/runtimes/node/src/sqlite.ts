import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  hintKeys,
  JourneyBuffer,
  type JourneyBufferService,
  type JourneyItem,
  Scheduler,
  type SchedulerService,
  StorageError,
} from "@auththread/adapter-kit";
import {
  ConfigSnapshotSchema,
  ConfigStore,
  ConfigStoreError,
  type ConfigStoreService,
} from "@auththread/config";
import type { CorrelationHints, TraceId } from "@auththread/schema";
import { decodeJourneyItem } from "@auththread/stitcher";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Ref,
  Schema,
  type Scope,
} from "effect";

export interface SQLiteStoreOptions {
  /** File path, or ":memory:" for tests. */
  readonly path: string;
  /** Quiet period used when recovering deadlines for buffered items. */
  readonly quietMs?: number;
  readonly pollIntervalMs?: number;
  /** Start the deadline poller. Tests can disable it and call runDue. */
  readonly autoStart?: boolean;
  readonly onError?: (error: unknown) => Effect.Effect<void>;
}

export interface SQLiteStore {
  readonly buffer: JourneyBufferService;
  readonly scheduler: SchedulerService;
  readonly config: ConfigStoreService;
  readonly close: Effect.Effect<void>;
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS items (
  trace_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (trace_id, item_id)
);
CREATE INDEX IF NOT EXISTS items_trace_at ON items(trace_id, at_ms);

CREATE TABLE IF NOT EXISTS hints (
  hint_key TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  PRIMARY KEY (hint_key, trace_id)
);
CREATE INDEX IF NOT EXISTS hints_key_at ON hints(hint_key, at_ms);

CREATE TABLE IF NOT EXISTS transactions (
  tenant TEXT NOT NULL,
  tx TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant, tx)
);

CREATE TABLE IF NOT EXISTS deadlines (
  trace_id TEXT PRIMARY KEY,
  at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deadlines_at ON deadlines(at_ms);

CREATE TABLE IF NOT EXISTS trace_owners (
  trace_id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL
);
`;

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS config_snapshots (
  tenant TEXT NOT NULL,
  provider TEXT NOT NULL,
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  fetched_at INTEGER NOT NULL,
  hash TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS config_snapshots_latest
  ON config_snapshots(tenant, provider, seq DESC);
`;

/**
 * Numbered migrations, per ADR-0009. An older database has user_version 0 and
 * all five V1 tables, so the V1 script is a no-op there and V2 adds the ledger.
 */
const migrate = (database: DatabaseSync): void => {
  const row = database.prepare("PRAGMA user_version").get() as
    | { user_version?: number }
    | undefined;
  const version = row?.user_version ?? 0;

  if (version < 1) {
    database.exec("BEGIN IMMEDIATE");
    database.exec(SCHEMA_V1);
    database.exec("PRAGMA user_version = 1");
    database.exec("COMMIT");
  }
  if (version < 2) {
    database.exec("BEGIN IMMEDIATE");
    database.exec(SCHEMA_V2);
    database.exec("PRAGMA user_version = 2");
    database.exec("COMMIT");
  }
};

const stringValue = (value: unknown): string | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(value));

const tenantOf = (item: JourneyItem): string | undefined => {
  if (item.kind === "span") {
    const value = stringValue(item.span.attributes["auth.tenant"]);
    return value !== undefined && value.length > 0 ? value : undefined;
  }
  return item.event.tenant.length > 0 ? item.event.tenant : undefined;
};

const hintsOf = (item: JourneyItem, tenant: string): CorrelationHints => {
  if (item.kind === "span") {
    const attributes = item.span.attributes;
    const userHash = stringValue(attributes["auth.user.hash"]);
    const clientId = stringValue(attributes["auth.client_id"]);
    const transactionId = stringValue(attributes["auth.transaction.id"]);
    return {
      tenant,
      ...(userHash === undefined ? {} : { userHash }),
      ...(clientId === undefined ? {} : { clientId }),
      ...(transactionId === undefined ? {} : { transactionId }),
    };
  }
  return { ...item.event.hints, tenant };
};

const fail = (operation: string, cause: unknown): StorageError =>
  new StorageError({ operation, cause });

export const createSQLiteStore = (
  options: SQLiteStoreOptions,
): Effect.Effect<SQLiteStore, StorageError, Scope.Scope> =>
  Effect.gen(function* () {
    const db = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          if (options.path !== ":memory:") {
            mkdirSync(dirname(options.path), { recursive: true });
          }
          const database = new DatabaseSync(options.path);
          database.exec("PRAGMA journal_mode = WAL;");
          database.exec("PRAGMA synchronous = NORMAL;");
          database.exec("PRAGMA busy_timeout = 5000;");
          migrate(database);
          return database;
        },
        catch: (cause) => fail("open", cause),
      }),
      (database) => Effect.sync(() => database.close()),
    );

    const quietMs = options.quietMs ?? 10 * 60 * 1000;
    const pollIntervalMs = options.pollIntervalMs ?? 500;

    const transaction = <A>(
      operation: string,
      run: () => A,
    ): Effect.Effect<A, StorageError> =>
      Effect.acquireUseRelease(
        Effect.sync(() => db.exec("BEGIN IMMEDIATE")),
        () =>
          Effect.try({
            try: run,
            catch: (cause) => fail(operation, cause),
          }),
        (_resource, exit) =>
          Effect.sync(() => {
            if (exit._tag === "Failure") db.exec("ROLLBACK");
            else db.exec("COMMIT");
          }),
      );

    const ownerGet = db.prepare(
      "SELECT tenant FROM trace_owners WHERE trace_id = ?",
    );
    const ownerInsert = db.prepare(
      "INSERT INTO trace_owners (trace_id, tenant) VALUES (?, ?)",
    );
    const itemInsert = db.prepare(
      "INSERT OR IGNORE INTO items (trace_id, item_id, at_ms, kind, payload) VALUES (?, ?, ?, ?, ?)",
    );
    const itemRead = db.prepare(
      "SELECT payload FROM items WHERE trace_id = ? ORDER BY at_ms, item_id",
    );
    const itemDelete = db.prepare("DELETE FROM items WHERE trace_id = ?");
    const hintInsert = db.prepare(
      `INSERT INTO hints (hint_key, trace_id, at_ms) VALUES (?, ?, ?)
       ON CONFLICT(hint_key, trace_id) DO UPDATE SET
         at_ms = CASE WHEN excluded.at_ms > hints.at_ms THEN excluded.at_ms ELSE hints.at_ms END`,
    );
    const hintDelete = db.prepare("DELETE FROM hints WHERE trace_id = ?");
    const transactionInsert = db.prepare(
      `INSERT INTO transactions (tenant, tx, trace_id, at_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT(tenant, tx) DO UPDATE SET
         trace_id = excluded.trace_id,
         at_ms = CASE WHEN excluded.at_ms > transactions.at_ms THEN excluded.at_ms ELSE transactions.at_ms END`,
    );
    const transactionFind = db.prepare(
      "SELECT trace_id FROM transactions WHERE tenant = ? AND tx = ? AND at_ms BETWEEN ? AND ? ORDER BY at_ms DESC LIMIT 1",
    );
    const transactionDelete = db.prepare(
      "DELETE FROM transactions WHERE trace_id = ?",
    );
    const ownerDelete = db.prepare(
      "DELETE FROM trace_owners WHERE trace_id = ?",
    );
    const deadlineSchedule = db.prepare(
      `INSERT INTO deadlines (trace_id, at_ms) VALUES (?, ?)
       ON CONFLICT(trace_id) DO UPDATE SET
         at_ms = CASE WHEN excluded.at_ms > deadlines.at_ms THEN excluded.at_ms ELSE deadlines.at_ms END`,
    );
    const deadlineDue = db.prepare(
      "SELECT trace_id FROM deadlines WHERE at_ms <= ? ORDER BY at_ms",
    );
    const deadlineDelete = db.prepare(
      "DELETE FROM deadlines WHERE trace_id = ?",
    );
    const configLatest = db.prepare(
      "SELECT payload FROM config_snapshots WHERE tenant = ? AND provider = ? ORDER BY seq DESC LIMIT 1",
    );
    const configAppend = db.prepare(
      "INSERT INTO config_snapshots (tenant, provider, fetched_at, hash, payload) VALUES (?, ?, ?, ?, ?)",
    );

    yield* Effect.try({
      try: () =>
        db
          .prepare(
            `INSERT INTO deadlines (trace_id, at_ms)
             SELECT trace_id, MAX(at_ms) + ? FROM items WHERE true GROUP BY trace_id
             ON CONFLICT(trace_id) DO UPDATE SET
               at_ms = CASE WHEN excluded.at_ms > deadlines.at_ms THEN excluded.at_ms ELSE deadlines.at_ms END`,
          )
          .run(quietMs),
      catch: (cause) => fail("recover", cause),
    });

    const deleteRows = (traceId: string): void => {
      itemDelete.run(traceId);
      hintDelete.run(traceId);
      transactionDelete.run(traceId);
      deadlineDelete.run(traceId);
      ownerDelete.run(traceId);
    };

    const buffer: JourneyBufferService = {
      append: (traceId, item) =>
        Effect.gen(function* () {
          const tenant = tenantOf(item);
          const hints = hintsOf(item, tenant ?? "unknown");
          const conflict = yield* transaction("append", () => {
            if (tenant !== undefined) {
              const owner = ownerGet.get(traceId) as
                | { tenant: string }
                | undefined;
              if (owner !== undefined && owner.tenant !== tenant) return true;
              if (owner === undefined) ownerInsert.run(traceId, tenant);
            }

            itemInsert.run(
              traceId,
              item.id,
              item.atMs,
              item.kind,
              JSON.stringify(item),
            );
            for (const key of hintKeys(hints)) {
              hintInsert.run(key, traceId, item.atMs);
            }
            if (hints.transactionId !== undefined) {
              transactionInsert.run(
                tenant ?? "unknown",
                hints.transactionId,
                traceId,
                item.atMs,
              );
            }
            return false;
          });

          if (conflict)
            return yield* fail(
              "append",
              new Error("trace belongs to another tenant"),
            );
        }),
      read: (traceId) =>
        Effect.gen(function* () {
          const rows = yield* transaction("read", () =>
            (itemRead.all(traceId) as Array<{ payload: string }>).map(
              (row) => row.payload,
            ),
          );
          const items: JourneyItem[] = [];
          for (const payload of rows) {
            const value = yield* Effect.fromResult(
              Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(
                payload,
              ),
            ).pipe(Effect.mapError((cause) => fail("read", cause)));
            const decoded = yield* decodeJourneyItem(value).pipe(
              Effect.mapError((cause) =>
                fail("read", new Error(cause.message)),
              ),
            );
            items.push(decoded);
          }
          return items;
        }),
      delete: (traceId) =>
        transaction("delete", () => {
          deleteRows(traceId);
        }),
      indexHints: (traceId, hints, atMs) =>
        transaction("indexHints", () => {
          for (const key of hintKeys(hints)) hintInsert.run(key, traceId, atMs);
          if (hints.transactionId !== undefined) {
            transactionInsert.run(
              hints.tenant ?? "unknown",
              hints.transactionId,
              traceId,
              atMs,
            );
          }
        }),
      findByTransaction: (tenant, transactionId, windowMs, nowMs) =>
        transaction("findByTransaction", () => {
          const row = transactionFind.get(
            tenant,
            transactionId,
            nowMs - windowMs,
            nowMs + windowMs,
          ) as { trace_id: string } | undefined;
          return (row?.trace_id as TraceId | undefined) ?? null;
        }),
      findCandidates: (hints, windowMs, nowMs) =>
        transaction("findCandidates", () => {
          const keys = hintKeys(hints);
          if (keys.length === 0) return [];

          const placeholders = keys.map(() => "?").join(", ");
          const rows = db
            .prepare(
              `SELECT trace_id FROM hints
               WHERE hint_key IN (${placeholders}) AND at_ms BETWEEN ? AND ?
               GROUP BY trace_id HAVING COUNT(DISTINCT hint_key) = ?
               ORDER BY trace_id`,
            )
            .all(
              ...keys,
              nowMs - windowMs,
              nowMs + windowMs,
              keys.length,
            ) as Array<{
            trace_id: string;
          }>;
          return rows.map((row) => row.trace_id as TraceId);
        }),
      prune: (beforeMs) =>
        transaction("prune", () => {
          const old = db
            .prepare(
              "SELECT trace_id FROM items GROUP BY trace_id HAVING MAX(at_ms) < ?",
            )
            .all(beforeMs) as Array<{ trace_id: string }>;

          for (const row of old) deleteRows(row.trace_id);

          db.prepare("DELETE FROM hints WHERE at_ms < ?").run(beforeMs);
          db.prepare("DELETE FROM transactions WHERE at_ms < ?").run(beforeMs);
          db.prepare("DELETE FROM deadlines WHERE at_ms < ?").run(beforeMs);
          return old.length;
        }),
    };

    const handlers = yield* Ref.make(
      new Set<
        (traceId: TraceId, nowMs: number) => Effect.Effect<void, StorageError>
      >(),
    );

    const runDue = (nowMs: number): Effect.Effect<void, StorageError> =>
      Effect.gen(function* () {
        const due = yield* Effect.try({
          try: () => deadlineDue.all(nowMs) as Array<{ trace_id: string }>,
          catch: (cause) => fail("runDue", cause),
        });

        for (const row of due) {
          const traceId = row.trace_id as TraceId;
          yield* Effect.gen(function* () {
            for (const handler of yield* Ref.get(handlers)) {
              yield* handler(traceId, nowMs);
            }
            yield* Effect.try({
              try: () => deadlineDelete.run(traceId),
              catch: (cause) => fail("runDue", cause),
            });
          }).pipe(
            Effect.catchCause((cause) =>
              options.onError === undefined
                ? Effect.logError(cause)
                : options.onError(cause),
            ),
          );
        }
      });

    const scheduler: SchedulerService = {
      schedule: (traceId, atMs) =>
        transaction("schedule", () => {
          deadlineSchedule.run(traceId, atMs);
        }),
      cancel: (traceId) =>
        transaction("cancel", () => {
          deadlineDelete.run(traceId);
        }),
      onDue: (handler) =>
        Effect.acquireRelease(
          Ref.update(handlers, (current) => new Set([...current, handler])),
          () =>
            Ref.update(handlers, (current) => {
              const next = new Set(current);
              next.delete(handler);
              return next;
            }),
        ),
      runDue,
    };

    const config: ConfigStoreService = {
      latest: (tenant, provider) =>
        Effect.gen(function* () {
          const row = yield* transaction("config.latest", () => {
            return configLatest.get(tenant, provider) as
              | { payload: string }
              | undefined;
          }).pipe(
            Effect.mapError(
              (cause) => new ConfigStoreError({ operation: "latest", cause }),
            ),
          );
          if (row === undefined) return Option.none();
          const decoded = yield* Effect.fromResult(
            Schema.decodeUnknownResult(
              Schema.fromJsonString(ConfigSnapshotSchema),
            )(row.payload),
          ).pipe(
            Effect.mapError(
              (cause) => new ConfigStoreError({ operation: "latest", cause }),
            ),
          );
          return Option.some(decoded);
        }),
      append: (tenant, provider, snapshot) =>
        transaction("config.append", () => {
          configAppend.run(
            tenant,
            provider,
            snapshot.fetchedAt,
            snapshot.hash,
            JSON.stringify(snapshot),
          );
        }).pipe(
          Effect.mapError(
            (cause) => new ConfigStoreError({ operation: "append", cause }),
          ),
          Effect.asVoid,
        ),
    };

    if (options.autoStart !== false) {
      yield* Effect.forever(
        Effect.andThen(
          Effect.sleep(Duration.millis(pollIntervalMs)),
          Clock.currentTimeMillis,
        ).pipe(
          Effect.flatMap(runDue),
          Effect.catchCause((cause) =>
            options.onError === undefined
              ? Effect.logError(cause)
              : options.onError(cause),
          ),
        ),
      ).pipe(Effect.forkScoped);
    }

    let closed = false;
    return {
      buffer,
      scheduler,
      config,
      close: Effect.sync(() => {
        if (closed) return;
        closed = true;
        db.close();
      }),
    };
  });

export const sqliteStoreLayer = (
  options: SQLiteStoreOptions,
): Layer.Layer<JourneyBuffer | Scheduler | ConfigStore, StorageError> =>
  Layer.effectContext(
    Effect.map(createSQLiteStore(options), (store) =>
      Context.make(JourneyBuffer, store.buffer).pipe(
        Context.add(Scheduler, store.scheduler),
        Context.add(ConfigStore, store.config),
      ),
    ),
  );
