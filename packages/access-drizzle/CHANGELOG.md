# @croco/access-drizzle

## 0.0.5

### Patch Changes

- b278729: - fix: block critical test tooling advisories
- 7cdfcae: Declare audited package side effects so bundlers remove pure imports while preserving required initialization and CSS.
- 50db523: Make access decisions authoritative and statically consistent: allow results always carry
  `allowed: true`, while deny and abstain results always carry `allowed: false` across the engine,
  Drizzle provider, guards, and generated SaaS provider.
- 17c8730: Resolve ESM and CommonJS consumers to declaration files matching each published implementation format.
- 0d662c6: Build and test these packages against Node.js 24: development dependencies now use `@types/node` `^24`, and SQLite
  test suites use `better-sqlite3` `^12.11.1`, which ships Node.js 24 prebuilt binaries. Runtime code and published
  entrypoints are unchanged.
- 67e0cbe: fix: resolve published package types before runtime conditions
- dbd8b0d: Build and test tooling moves to patched releases: Vitest 4.1.12 (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) and esbuild 0.28.2 (GHSA-67mh-4wv8-2f99, GHSA-g7r4-m6w7-qqqr) for packages that bundle with esbuild in tests, plus wrangler 4.176.0 where the Workers tests run it. Only development dependencies change; published runtime code and dependency ranges stay the same.
- 5d54fb4: declare Apache-2.0 license across all publishable package manifests and ship LICENSE in published packages
- 3a658df: Resolve access granted through tenant-scoped group and role membership chains.
- 555d5fe: Expose composable Drizzle database capability contracts, use them across adapters, and replace the ambiguous audit and metering `DrizzleDb` exports with adapter-specific database types.
- Updated dependencies [a661a90]
- Updated dependencies [f43da6f]
- Updated dependencies [3783f28]
- Updated dependencies [47495f9]
- Updated dependencies [4ca14ab]
- Updated dependencies [38cba9c]
- Updated dependencies [b278729]
- Updated dependencies [7008727]
- Updated dependencies [868ea09]
- Updated dependencies [7cdfcae]
- Updated dependencies [9404839]
- Updated dependencies [26f4b9e]
- Updated dependencies [2cc5438]
- Updated dependencies [d1a03e6]
- Updated dependencies [3342494]
- Updated dependencies [1ddca3b]
- Updated dependencies [50db523]
- Updated dependencies [7df16bb]
- Updated dependencies [0fa2546]
- Updated dependencies [008f3f0]
- Updated dependencies [500c048]
- Updated dependencies [543eda3]
- Updated dependencies [6489abb]
- Updated dependencies [6aeb0b0]
- Updated dependencies [dda0a50]
- Updated dependencies [7d248c5]
- Updated dependencies [9b379dd]
- Updated dependencies [2ee02cb]
- Updated dependencies [be7408f]
- Updated dependencies [16cc286]
- Updated dependencies [734c41b]
- Updated dependencies [eed5e70]
- Updated dependencies [cfdc20a]
- Updated dependencies [0b5e89b]
- Updated dependencies [8ab3c0e]
- Updated dependencies [17c8730]
- Updated dependencies [0d662c6]
- Updated dependencies [67e0cbe]
- Updated dependencies [e3bb85e]
- Updated dependencies [4a15ff9]
- Updated dependencies [dbd8b0d]
- Updated dependencies [fd8e5b1]
- Updated dependencies [1c843a5]
- Updated dependencies [45882f1]
- Updated dependencies [f0c328e]
- Updated dependencies [6bac6de]
- Updated dependencies [f38d9fa]
- Updated dependencies [efb33f9]
- Updated dependencies [157089a]
- Updated dependencies [5d54fb4]
- Updated dependencies [16ff048]
- Updated dependencies [8030154]
- Updated dependencies [b68b670]
- Updated dependencies [56f440b]
- Updated dependencies [afd50b0]
- Updated dependencies [563be32]
- Updated dependencies [8dc091a]
- Updated dependencies [8aa72a1]
- Updated dependencies [3240609]
- Updated dependencies [f141c18]
- Updated dependencies [555d5fe]
- Updated dependencies [37b79ce]
- Updated dependencies [09aeaac]
- Updated dependencies [fccf65b]
- Updated dependencies [f9193be]
- Updated dependencies [d0ac805]
- Updated dependencies [8c1acbd]
- Updated dependencies [99da854]
- Updated dependencies [e493f8b]
- Updated dependencies [ae125e4]
- Updated dependencies [76e734f]
- Updated dependencies [370ee55]
  - @croco/access-core@0.0.5
  - @croco/tx-drizzle@0.1.0
  - @croco/framework-context@0.1.0

## 0.0.4

### Patch Changes

- 513188f: Drizzle-backed SaaS adapters now publish shared conformance evidence and redacted readiness diagnostics before beta maturity.
- a61dcd4: Public package manifests now expose normalized publish-time entrypoints for dist-based runtime and type resolution.
- d707a0c: Published package manifests now declare the Croco framework GitHub repository metadata required for npm provenance verification.
- Updated dependencies [ee924c0]
- Updated dependencies [5403360]
- Updated dependencies [e12e825]
- Updated dependencies [6831875]
- Updated dependencies [a61dcd4]
- Updated dependencies [29bad18]
- Updated dependencies [4c7fcd9]
- Updated dependencies [1dc1607]
- Updated dependencies [d707a0c]
- Updated dependencies [aacdad6]
- Updated dependencies [9c2ac20]
- Updated dependencies [de7610e]
- Updated dependencies [14bd9f8]
- Updated dependencies [0618b12]
- Updated dependencies [41ee87a]
- Updated dependencies [c54e7b5]
- Updated dependencies [d1552a5]
  - @croco/framework-context@0.0.4
  - @croco/access-core@0.0.4

## 0.0.3

### Patch Changes

- 99f2a6b: fix: align CommonJS package export maps with emitted dist files
- Updated dependencies [99f2a6b]
- Updated dependencies [99f2a6b]
- Updated dependencies [99f2a6b]
  - @croco/framework-context@0.0.3
  - @croco/access-core@0.0.3
