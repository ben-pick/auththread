import { type ConfigSnapshot, sealConfigSnapshot } from "@auththread/config";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import {
  createConfigDurableObject,
  createDurableObjectConfigClient,
  createDurableObjectConfigStore,
  type DurableObjectNamespaceLike,
} from "./config-store.ts";
import type { DurableObjectStorageLike } from "./storage.ts";

class FakeStorage implements DurableObjectStorageLike {
  readonly map = new Map<string, unknown>();
  readonly listOptions: Array<{
    prefix?: string;
    reverse?: boolean;
    limit?: number;
  }> = [];

  async get<T>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
  async list<T>(
    options: { prefix?: string; reverse?: boolean; limit?: number } = {},
  ): Promise<Map<string, T>> {
    this.listOptions.push(options);
    const prefix = options.prefix ?? "";
    let entries = [...this.map.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    if (options.reverse === true) entries = entries.reverse();
    if (options.limit !== undefined) entries = entries.slice(0, options.limit);
    return new Map(entries as Array<[string, T]>);
  }
  async getAlarm(): Promise<number | null> {
    return null;
  }
  async setAlarm(): Promise<void> {}
  async deleteAlarm(): Promise<void> {}
}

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

describe("durable object config store", () => {
  it.effect("appends and returns the latest snapshot", () =>
    Effect.gen(function* () {
      const storage = new FakeStorage();
      const store = createDurableObjectConfigStore(storage);

      expect(yield* store.latest("acme", "auth0")).toEqual(Option.none());

      const first = snapshot("First", 1);
      yield* store.append("acme", "auth0", first);
      const latestFirst = yield* store.latest("acme", "auth0");
      expect(Option.isSome(latestFirst)).toBe(true);
      if (Option.isSome(latestFirst)) {
        expect(latestFirst.value.hash).toBe(first.hash);
      }

      const second = snapshot("Second", 2);
      yield* store.append("acme", "auth0", second);
      const latestSecond = yield* store.latest("acme", "auth0");
      if (Option.isSome(latestSecond)) {
        expect(latestSecond.value.hash).toBe(second.hash);
      }

      const keys = [...storage.map.keys()].filter((key) =>
        key.startsWith("config:auth0:"),
      );
      expect(keys).toHaveLength(2);
      expect(keys.sort()[1]).toBe("config:auth0:00000000000000000002");
      expect(storage.listOptions.every((options) => options.limit === 1)).toBe(
        true,
      );
    }),
  );

  it.effect("keeps provider ids with a shared prefix apart", () =>
    Effect.gen(function* () {
      const storage = new FakeStorage();
      const store = createDurableObjectConfigStore(storage);
      const base = snapshot("Auth0", 1);
      const custom = snapshot("Custom", 2);

      yield* store.append("acme", "auth0", base);
      yield* store.append("acme", "auth0:custom", custom);

      const baseLatest = yield* store.latest("acme", "auth0");
      const customLatest = yield* store.latest("acme", "auth0:custom");
      if (Option.isSome(baseLatest)) {
        expect(baseLatest.value.hash).toBe(base.hash);
      }
      if (Option.isSome(customLatest)) {
        expect(customLatest.value.hash).toBe(custom.hash);
      }

      yield* store.append("acme", "auth0", snapshot("Auth0 next", 3));
      expect([...storage.map.keys()]).toContain(
        "config:auth0:00000000000000000002",
      );
      expect([...storage.map.keys()]).toContain(
        "config:auth0%3Acustom:00000000000000000001",
      );
    }),
  );

  it.effect("surfaces a corrupt payload", () =>
    Effect.gen(function* () {
      const storage = new FakeStorage();
      const store = createDurableObjectConfigStore(storage);
      yield* store.append("acme", "auth0", snapshot("One", 1));
      storage.map.set("config:auth0:00000000000000000001", "not-json");

      const error = yield* store.latest("acme", "auth0").pipe(Effect.flip);
      expect(error.operation).toBe("latest");
    }),
  );

  it.effect("serves the snapshot over its HTTP API", () =>
    Effect.gen(function* () {
      const storage = new FakeStorage();
      const Runtime = createConfigDurableObject();
      const instance = new Runtime({ storage });
      const body = snapshot("One", 1);

      const put = yield* Effect.promise(() =>
        instance.fetch(
          new Request("https://config/snapshot?tenant=acme&provider=auth0", {
            method: "PUT",
            body: JSON.stringify(body),
          }),
        ),
      );
      expect(put.status).toBe(200);

      const get = yield* Effect.promise(() =>
        instance.fetch(
          new Request("https://config/snapshot?tenant=acme&provider=auth0"),
        ),
      );
      expect(get.status).toBe(200);
      expect(yield* Effect.promise(() => get.json())).toMatchObject({
        hash: body.hash,
      });

      const missing = yield* Effect.promise(() =>
        instance.fetch(
          new Request("https://config/snapshot?tenant=acme&provider=okta"),
        ),
      );
      expect(missing.status).toBe(404);
    }),
  );

  it.effect("proxies through one object per tenant", () =>
    Effect.gen(function* () {
      const Runtime = createConfigDurableObject();
      const acmeStorage = new FakeStorage();
      const globexStorage = new FakeStorage();
      const objects = new Map([
        ["acme", new Runtime({ storage: acmeStorage })],
        ["globex", new Runtime({ storage: globexStorage })],
      ]);
      const namespace: DurableObjectNamespaceLike = {
        idFromName: (name) => name,
        get: (id) => ({
          fetch: (request) => {
            const instance = objects.get(String(id));
            return instance === undefined
              ? Promise.resolve(
                  Response.json({ error: "missing" }, { status: 404 }),
                )
              : instance.fetch(request);
          },
        }),
      };
      const client = createDurableObjectConfigClient(namespace);
      const body = snapshot("Acme", 1);

      yield* client.append("acme", "auth0", body);
      expect(yield* client.latest("globex", "auth0")).toEqual(Option.none());

      const latest = yield* client.latest("acme", "auth0");
      expect(Option.isSome(latest)).toBe(true);
      if (Option.isSome(latest)) expect(latest.value.hash).toBe(body.hash);
    }),
  );
});
