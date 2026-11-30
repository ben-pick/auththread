import { compareStrings } from "@auththread/schema";
import type { ConfigSnapshot } from "./snapshot.ts";

export const CONFIG_CHANGE_CODES = [
  "auth.config.connection.added",
  "auth.config.connection.removed",
  "auth.config.connection.strategy.changed",
  "auth.config.connection.name.changed",
  "auth.config.connection.protocol.changed",
  "auth.config.connection.enabled.changed",
  "auth.config.connection.domains.changed",
  "auth.config.connection.claim.changed",
  "auth.config.connection.setting.changed",
  "auth.config.cert.added",
  "auth.config.cert.removed",
  "auth.config.hook.added",
  "auth.config.hook.removed",
  "auth.config.hook.name.changed",
  "auth.config.hook.version.changed",
  "auth.config.hook.status.changed",
  "auth.config.hook.runtime.changed",
  "auth.config.hook.triggers.changed",
  "auth.config.hook.updated_at.changed",
] as const;

export type ConfigChangeCode = (typeof CONFIG_CHANGE_CODES)[number];

export type ConfigChangeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | null;

export interface ConfigChange {
  readonly code: ConfigChangeCode;
  readonly target:
    | { readonly kind: "connection"; readonly id: string }
    | { readonly kind: "hook"; readonly id: string };
  /** Claim key, setting key, or certificate fingerprint. */
  readonly field?: string;
  readonly before?: ConfigChangeValue;
  readonly after?: ConfigChangeValue;
}

const codeIndex = new Map<ConfigChangeCode, number>(
  CONFIG_CHANGE_CODES.map((code, index) => [code, index]),
);

const uniqueSorted = (values: readonly string[]): string[] =>
  [...new Set(values)].sort(compareStrings);

const sameArray = (
  left: readonly string[],
  right: readonly string[],
): boolean =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

const sameOptionalArray = (
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean => {
  if (left === undefined || right === undefined) return left === right;
  return sameArray(left, right);
};

const optional = (
  value: string | number | boolean | undefined,
): ConfigChangeValue => (value === undefined ? null : value);

/** Read only an own property. A missing `toString` must be absent, not inherited. */
const ownValue = <Value>(
  record: Readonly<Record<string, Value>>,
  key: string,
): Value | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

const sameValue = (
  left: ConfigChangeValue,
  right: ConfigChangeValue,
): boolean => {
  if (Array.isArray(left) && Array.isArray(right))
    return sameArray(left, right);
  return left === right;
};

const compareChanges = (left: ConfigChange, right: ConfigChange): number => {
  const kind = compareStrings(left.target.kind, right.target.kind);
  if (kind !== 0) return kind;
  const id = compareStrings(left.target.id, right.target.id);
  if (id !== 0) return id;
  const code =
    (codeIndex.get(left.code) ?? 0) - (codeIndex.get(right.code) ?? 0);
  if (code !== 0) return code;
  return compareStrings(left.field ?? "", right.field ?? "");
};

/**
 * Deterministic change set. Input order never affects the output: connections
 * are keyed by id, hooks by id, and the result is sorted.
 */
export const diffConfig = (
  before: ConfigSnapshot,
  after: ConfigSnapshot,
): ConfigChange[] => {
  const changes: ConfigChange[] = [];

  const push = (
    code: ConfigChangeCode,
    target: ConfigChange["target"],
    value: {
      readonly field?: string;
      readonly before?: ConfigChangeValue;
      readonly after?: ConfigChangeValue;
    } = {},
  ): void => {
    changes.push({
      code,
      target,
      ...(value.field === undefined ? {} : { field: value.field }),
      ...(value.before === undefined ? {} : { before: value.before }),
      ...(value.after === undefined ? {} : { after: value.after }),
    });
  };

  const beforeConnections = new Map(
    before.connections.map((connection) => [connection.id, connection]),
  );
  const afterConnections = new Map(
    after.connections.map((connection) => [connection.id, connection]),
  );

  for (const id of uniqueSorted([
    ...beforeConnections.keys(),
    ...afterConnections.keys(),
  ])) {
    const target = { kind: "connection" as const, id };
    const previous = beforeConnections.get(id);
    const next = afterConnections.get(id);

    if (previous === undefined) {
      push("auth.config.connection.added", target);
      continue;
    }
    if (next === undefined) {
      push("auth.config.connection.removed", target);
      continue;
    }

    if (previous.strategy !== next.strategy) {
      push("auth.config.connection.strategy.changed", target, {
        before: previous.strategy,
        after: next.strategy,
      });
    }
    if (previous.name !== next.name) {
      push("auth.config.connection.name.changed", target, {
        before: optional(previous.name),
        after: optional(next.name),
      });
    }
    if (previous.protocol !== next.protocol) {
      push("auth.config.connection.protocol.changed", target, {
        before: previous.protocol,
        after: next.protocol,
      });
    }
    if (previous.enabled !== next.enabled) {
      push("auth.config.connection.enabled.changed", target, {
        before: optional(previous.enabled),
        after: optional(next.enabled),
      });
    }

    const previousDomains = uniqueSorted(previous.domains);
    const nextDomains = uniqueSorted(next.domains);
    if (!sameArray(previousDomains, nextDomains)) {
      push("auth.config.connection.domains.changed", target, {
        before: previousDomains,
        after: nextDomains,
      });
    }

    const claimKeys = uniqueSorted([
      ...Object.keys(previous.claims),
      ...Object.keys(next.claims),
    ]);
    for (const key of claimKeys) {
      const left = ownValue(previous.claims, key);
      const right = ownValue(next.claims, key);
      const normalisedLeft: ConfigChangeValue =
        left === undefined ? null : left;
      const normalisedRight: ConfigChangeValue =
        right === undefined ? null : right;
      if (!sameValue(normalisedLeft, normalisedRight)) {
        push("auth.config.connection.claim.changed", target, {
          field: key,
          before: normalisedLeft,
          after: normalisedRight,
        });
      }
    }

    const settingKeys = uniqueSorted([
      ...Object.keys(previous.settings),
      ...Object.keys(next.settings),
    ]);
    for (const key of settingKeys) {
      const left = ownValue(previous.settings, key);
      const right = ownValue(next.settings, key);
      if (left !== right) {
        push("auth.config.connection.setting.changed", target, {
          field: key,
          before: optional(left),
          after: optional(right),
        });
      }
    }

    const previousCerts = new Map(
      previous.signingCerts.map((cert) => [cert.fingerprint, cert]),
    );
    const nextCerts = new Map(
      next.signingCerts.map((cert) => [cert.fingerprint, cert]),
    );
    for (const fingerprint of uniqueSorted([
      ...previousCerts.keys(),
      ...nextCerts.keys(),
    ])) {
      const had = previousCerts.has(fingerprint);
      const has = nextCerts.has(fingerprint);
      if (!had) {
        push("auth.config.cert.added", target, { field: fingerprint });
      } else if (!has) {
        push("auth.config.cert.removed", target, { field: fingerprint });
      }
    }
  }

  const beforeHooks = new Map(before.hooks.map((hook) => [hook.id, hook]));
  const afterHooks = new Map(after.hooks.map((hook) => [hook.id, hook]));

  for (const id of uniqueSorted([
    ...beforeHooks.keys(),
    ...afterHooks.keys(),
  ])) {
    const target = { kind: "hook" as const, id };
    const previous = beforeHooks.get(id);
    const next = afterHooks.get(id);

    if (previous === undefined) {
      push("auth.config.hook.added", target);
      continue;
    }
    if (next === undefined) {
      push("auth.config.hook.removed", target);
      continue;
    }

    if (previous.name !== next.name) {
      push("auth.config.hook.name.changed", target, {
        before: previous.name,
        after: next.name,
      });
    }
    if (previous.version !== next.version) {
      push("auth.config.hook.version.changed", target, {
        before: previous.version,
        after: next.version,
      });
    }
    if (previous.status !== next.status) {
      push("auth.config.hook.status.changed", target, {
        before: optional(previous.status),
        after: optional(next.status),
      });
    }
    if (previous.runtime !== next.runtime) {
      push("auth.config.hook.runtime.changed", target, {
        before: optional(previous.runtime),
        after: optional(next.runtime),
      });
    }
    if (!sameOptionalArray(previous.triggers, next.triggers)) {
      push("auth.config.hook.triggers.changed", target, {
        before: previous.triggers ?? null,
        after: next.triggers ?? null,
      });
    }
    if (previous.updatedAt !== next.updatedAt) {
      push("auth.config.hook.updated_at.changed", target, {
        before: optional(previous.updatedAt),
        after: optional(next.updatedAt),
      });
    }
  }

  return changes.sort(compareChanges);
};
