import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

const assert = (condition: boolean, message: string): void => {
  if (!condition) throw new Error(message);
};

const workerPackage = JSON.parse(
  read("templates/cloudflare-worker/package.json"),
) as {
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};

assert(
  workerPackage.dependencies?.["@auththread/sdk"]?.startsWith("^") === true,
  "the Worker template must install a published @auththread/sdk version",
);

const sdkVersion = (
  JSON.parse(read("packages/sdk/package.json")) as { version?: string }
).version;
const templateSdkRange = workerPackage.dependencies?.["@auththread/sdk"];

const notOlder = (
  range: string | undefined,
  version: string | undefined,
): boolean => {
  if (range === undefined || version === undefined) return false;
  const [rangeMajor = 0, rangeMinor = 0] = range
    .replace(/^\^/, "")
    .split(".")
    .map(Number);
  const [versionMajor = 0, versionMinor = 0] = version.split(".").map(Number);
  return (
    rangeMajor > versionMajor ||
    (rangeMajor === versionMajor && rangeMinor >= versionMinor)
  );
};

assert(
  notOlder(templateSdkRange, sdkVersion),
  "the Worker template's @auththread/sdk range must not be older than the workspace SDK",
);
assert(
  workerPackage.scripts?.deploy === "wrangler deploy",
  "the Worker template must deploy with Wrangler",
);

const wrangler = read("templates/cloudflare-worker/wrangler.jsonc");
assert(
  wrangler.includes('"AUTHTHREAD_TENANTS"'),
  "the Worker template must declare AUTHTHREAD_TENANTS",
);
assert(
  wrangler.includes('"JourneyDurableObject"'),
  "the Worker template must bind the Durable Object class",
);
assert(
  wrangler.includes('"CONFIG"') && wrangler.includes('"ConfigDurableObject"'),
  "the Worker template must bind the config Durable Object",
);
assert(
  wrangler.includes('"triggers"') && wrangler.includes('"crons"'),
  "the Worker template must declare a cron trigger",
);
assert(
  !(wrangler.includes('"exports"') && wrangler.includes('"migrations"')),
  "wrangler.jsonc must not declare both exports and migrations",
);

const workerSource = read("templates/cloudflare-worker/src/index.ts");
assert(
  workerSource.includes("createJourneyDurableObject"),
  "the Worker template must use the SDK Cloudflare runtime",
);
assert(
  workerSource.includes("checkConfigDrift") &&
    workerSource.includes("ConfigDurableObject"),
  "the Worker template must run config drift from the cron handler",
);

const compose = read("examples/local-compose/compose.yaml");
assert(
  compose.includes("ghcr.io/ben-pick/auththread"),
  "compose must pin the published image",
);
assert(
  compose.includes("AUTHTHREAD_CONFIG"),
  "compose must mount the tenant config contract",
);

console.log("deployment templates are consistent");

// Typecheck the template against the workspace source. Published packages use
// dist declarations, but the source exports are enough to catch API drift.
const temp = mkdtempSync(join(tmpdir(), "auththread-template-"));
try {
  cpSync(join(root, "templates/cloudflare-worker"), temp, { recursive: true });
  const modules = join(temp, "node_modules/@auththread");
  mkdirSync(modules, { recursive: true });
  const packageDirs = [
    "packages/core/schema",
    "packages/core/otlp",
    "packages/core/config",
    "packages/core/adapter-kit",
    "packages/core/stitcher",
    "packages/sdk",
    "packages/providers/auth0",
    "packages/providers/oidc",
    "packages/runtimes/node",
    "packages/runtimes/cloudflare",
    "packages/sinks/otlp",
    "packages/sinks/wide-event",
    "packages/sinks/webhook",
    "packages/sinks/object-store",
  ];
  for (const directory of packageDirs) {
    const manifest = JSON.parse(
      readFileSync(join(root, directory, "package.json"), "utf8"),
    ) as { name: string };
    symlinkSync(
      join(root, directory),
      join(modules, manifest.name.replace("@auththread/", "")),
      "dir",
    );
  }
  symlinkSync(
    join(root, "node_modules/effect"),
    join(temp, "node_modules/effect"),
    "dir",
  );
  mkdirSync(join(temp, "node_modules/@cloudflare"), { recursive: true });
  symlinkSync(
    join(
      root,
      "examples/cloudflare-worker/node_modules/@cloudflare/workers-types",
    ),
    join(temp, "node_modules/@cloudflare/workers-types"),
    "dir",
  );
  execFileSync("pnpm", ["exec", "tsc", "-p", join(temp, "tsconfig.json")], {
    cwd: root,
    stdio: "pipe",
  });
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log("Cloudflare template typechecks");
