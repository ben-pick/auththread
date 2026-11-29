# @auththread/config

Neutral provider configuration snapshots, deterministic digests and drift detection.

## Install

```sh
pnpm add @auththread/config
```

## Usage

```ts
import {
  checkConfigDrift,
  diffConfig,
  memoryConfigStoreLayer,
  sealConfigSnapshot,
} from "@auththread/config";
```

`sealConfigSnapshot` sets the version and content hash. `diffConfig` returns a
versioned, deterministic change set. `checkConfigDrift` fetches a snapshot,
compares it with the stored one and reports drift through a callback.

## Documentation

See the [auththread repository](https://github.com/ben-pick/auththread) for the
full documentation, deployment instructions and conformance rules.

## License

MIT
