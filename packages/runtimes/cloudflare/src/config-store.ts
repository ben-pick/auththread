import {
  type ConfigSnapshot,
  ConfigSnapshotSchema,
  ConfigStoreError,
  type ConfigStoreService,
} from "@auththread/config";
import { Effect, Option, Schema } from "effect";
import type {
  DurableObjectStateLike,
  DurableObjectStorageLike,
} from "./storage.ts";

export interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

// Encode the provider so `auth0` and `auth0:custom` cannot share a prefix.
const keyPrefix = (provider: string): string =>
  `config:${encodeURIComponent(provider)}:`;

const keyFor = (provider: string, sequence: number): string =>
  `${keyPrefix(provider)}${String(sequence).padStart(20, "0")}`;

const failure = (operation: string, cause: unknown): ConfigStoreError =>
  new ConfigStoreError({ operation, cause });

const decodeSnapshot = (
  payload: string,
  operation: string,
): Effect.Effect<ConfigSnapshot, ConfigStoreError> =>
  Effect.fromResult(
    Schema.decodeUnknownResult(Schema.fromJsonString(ConfigSnapshotSchema))(
      payload,
    ),
  ).pipe(Effect.mapError((cause) => failure(operation, cause)));

/** Durable Object storage is serialized per object, so append assigns the next sequence safely. */
export const createDurableObjectConfigStore = (
  storage: DurableObjectStorageLike,
): ConfigStoreService => {
  // Only the newest key is needed, so the ledger never loads its history.
  const latestEntries = (provider: string) =>
    Effect.tryPromise({
      try: () =>
        storage.list<string>({
          prefix: keyPrefix(provider),
          reverse: true,
          limit: 1,
        }),
      catch: (cause) => failure("list", cause),
    });

  return {
    latest: (_tenant, provider) =>
      Effect.gen(function* () {
        const found = yield* latestEntries(provider);
        let latestKey: string | undefined;
        for (const key of found.keys()) {
          if (latestKey === undefined || key > latestKey) latestKey = key;
        }
        if (latestKey === undefined) return Option.none();
        const payload = found.get(latestKey);
        if (payload === undefined) return Option.none();
        return Option.some(yield* decodeSnapshot(payload, "latest"));
      }),
    append: (_tenant, provider, snapshot) =>
      Effect.gen(function* () {
        const found = yield* latestEntries(provider);
        let sequence = 0;
        for (const key of found.keys()) {
          const value = Number(key.slice(keyPrefix(provider).length));
          if (Number.isFinite(value) && value > sequence) sequence = value;
        }
        yield* Effect.tryPromise({
          try: () =>
            storage.put(
              keyFor(provider, sequence + 1),
              JSON.stringify(snapshot),
            ),
          catch: (cause) => failure("append", cause),
        });
      }),
  };
};

const QuerySchema = Schema.Struct({
  tenant: Schema.String.check(Schema.isMinLength(1)),
  provider: Schema.String.check(Schema.isMinLength(1)),
});

const decodeQuery = (
  url: URL,
): Effect.Effect<typeof QuerySchema.Type, ConfigStoreError> =>
  Effect.fromResult(
    Schema.decodeUnknownResult(QuerySchema)(
      Object.fromEntries(url.searchParams.entries()),
    ),
  ).pipe(Effect.mapError((cause) => failure("decode", cause)));

const decodeBody = (
  request: Request,
): Effect.Effect<ConfigSnapshot, ConfigStoreError> =>
  Effect.gen(function* () {
    const body = yield* Effect.tryPromise({
      try: () => request.json(),
      catch: (cause) => failure("decode", cause),
    });
    return yield* Effect.fromResult(
      Schema.decodeUnknownResult(ConfigSnapshotSchema)(body),
    ).pipe(Effect.mapError((cause) => failure("decode", cause)));
  });

const json = (body: unknown, status: number): Response =>
  Response.json(body, { status });

const handle = (
  store: ConfigStoreService,
  request: Request,
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const url = new URL(request.url);
    if (url.pathname !== "/snapshot") {
      return json({ error: "not found" }, 404);
    }

    const query = yield* decodeQuery(url);

    if (request.method === "GET") {
      const snapshot = yield* store.latest(query.tenant, query.provider);
      return Option.isSome(snapshot)
        ? json(snapshot.value, 200)
        : json({ error: "not found" }, 404);
    }

    if (request.method === "PUT") {
      const snapshot = yield* decodeBody(request);
      if (snapshot.provider !== query.provider) {
        return json({ error: "provider mismatch" }, 400);
      }
      yield* store.append(query.tenant, query.provider, snapshot);
      return json({ appended: true }, 200);
    }

    return json({ error: "method not allowed" }, 405);
  }).pipe(
    Effect.catchTag("ConfigStoreError", (error) =>
      Effect.succeed(
        json(
          {
            error: error.operation,
            cause: String(error.cause),
          },
          500,
        ),
      ),
    ),
  );

export const createConfigDurableObject = () => {
  return class ConfigDurableObject {
    readonly store: ConfigStoreService;

    constructor(state: DurableObjectStateLike) {
      this.store = createDurableObjectConfigStore(state.storage);
    }

    fetch(request: Request): Promise<Response> {
      return Effect.runPromise(handle(this.store, request));
    }
  };
};

const requestFor = (
  tenant: string,
  provider: string,
  init?: RequestInit,
): Request => {
  const url = new URL("https://config/snapshot");
  url.searchParams.set("tenant", tenant);
  url.searchParams.set("provider", provider);
  return new Request(url, init);
};

const stubFor = (
  namespace: DurableObjectNamespaceLike,
  tenant: string,
): DurableObjectStubLike => namespace.get(namespace.idFromName(tenant));

export const createDurableObjectConfigClient = (
  namespace: DurableObjectNamespaceLike,
): ConfigStoreService => {
  return {
    latest: (tenant, provider) =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: () =>
            stubFor(namespace, tenant).fetch(requestFor(tenant, provider)),
          catch: (cause) => failure("latest", cause),
        });
        if (response.status === 404) return Option.none();
        if (!response.ok) {
          return yield* failure(
            "latest",
            new Error(`status ${response.status}`),
          );
        }
        const body = yield* Effect.tryPromise({
          try: () => response.json(),
          catch: (cause) => failure("latest", cause),
        });
        const snapshot = yield* Effect.fromResult(
          Schema.decodeUnknownResult(ConfigSnapshotSchema)(body),
        ).pipe(Effect.mapError((cause) => failure("latest", cause)));
        return Option.some(snapshot);
      }),
    append: (tenant, provider, snapshot) =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: () =>
            stubFor(namespace, tenant).fetch(
              requestFor(tenant, provider, {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(snapshot),
              }),
            ),
          catch: (cause) => failure("append", cause),
        });
        if (!response.ok) {
          return yield* failure(
            "append",
            new Error(`status ${response.status}`),
          );
        }
      }),
  };
};
