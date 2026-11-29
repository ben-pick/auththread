import { Effect, Layer, Option, Ref } from "effect";
import { ConfigStore } from "./drift.ts";
import type { ConfigSnapshot } from "./snapshot.ts";

const keyOf = (tenant: string, provider: string): string =>
  JSON.stringify([tenant, provider]);

export const memoryConfigStoreLayer: Layer.Layer<ConfigStore> = Layer.effect(
  ConfigStore,
  Effect.gen(function* () {
    const snapshots = yield* Ref.make(new Map<string, ConfigSnapshot>());

    return ConfigStore.of({
      latest: (tenant, provider) =>
        Effect.map(Ref.get(snapshots), (current) =>
          Option.fromUndefinedOr(current.get(keyOf(tenant, provider))),
        ),
      append: (tenant, provider, snapshot) =>
        Ref.update(snapshots, (current) => {
          const next = new Map(current);
          next.set(keyOf(tenant, provider), snapshot);
          return next;
        }),
    });
  }),
);
