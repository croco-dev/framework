# @croco/billing-drizzle

## 0.1.0

### Minor Changes

- 3b99ee8: Customers can cancel directly or choose a supported registered retention action against an
  authorized subscription and authoritative refund quote. PostgreSQL preserves sessions, policy
  audits and existing billing lifecycle commands across retries and restarts. Customer and operator
  views distinguish cancellation scheduling, confirmed termination and independently confirmed refunds.

### Patch Changes

- f4e0a69: Keep subscription lifecycle reconciliation batches moving when another command fails or holds an event delivery lease. Batch retries wait 30 seconds after a failure and prioritize eligible commands whose last update is oldest.

  Upgrade both packages together for PostgreSQL. Custom stores must honor the retry cutoff argument to provide the new batch behavior.

- 17c8730: Resolve ESM and CommonJS consumers to declaration files matching each published implementation format.
- dbd8b0d: Build and test tooling moves to patched releases: Vitest 4.1.12 (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) and esbuild 0.28.2 (GHSA-67mh-4wv8-2f99, GHSA-g7r4-m6w7-qqqr) for packages that bundle with esbuild in tests, plus wrangler 4.176.0 where the Workers tests run it. Only development dependencies change; published runtime code and dependency ranges stay the same.
- e1566db: Preserve the current subscription when delayed webhooks target an external subscription that was already replaced. PostgreSQL installations must apply the additive `0002_subscription_replacements` migration before upgrading the adapter.
- Updated dependencies [0facb00]
- Updated dependencies [0645e1b]
- Updated dependencies [b278729]
- Updated dependencies [7cdfcae]
- Updated dependencies [30bad55]
- Updated dependencies [34b6c3d]
- Updated dependencies [d29c25b]
- Updated dependencies [3b99ee8]
- Updated dependencies [98b1a17]
- Updated dependencies [f4e0a69]
- Updated dependencies [2bbb09f]
- Updated dependencies [2f157b4]
- Updated dependencies [c1651c6]
- Updated dependencies [1f6522c]
- Updated dependencies [ec75eb4]
- Updated dependencies [c74e71d]
- Updated dependencies [ba1974d]
- Updated dependencies [523ed8a]
- Updated dependencies [ad3f0e8]
- Updated dependencies [bf62995]
- Updated dependencies [17c8730]
- Updated dependencies [67e0cbe]
- Updated dependencies [dbd8b0d]
- Updated dependencies [8c2b316]
- Updated dependencies [986ce2d]
- Updated dependencies [8630cf3]
- Updated dependencies [7721747]
- Updated dependencies [1c843a5]
- Updated dependencies [5d54fb4]
- Updated dependencies [913a115]
- Updated dependencies [8147656]
- Updated dependencies [b2edc40]
- Updated dependencies [d731f37]
- Updated dependencies [4643f60]
- Updated dependencies [dda0a50]
- Updated dependencies [0a8650a]
- Updated dependencies [da4175c]
- Updated dependencies [b2eef05]
- Updated dependencies [e1566db]
- Updated dependencies [5f9bddc]
- Updated dependencies [739926e]
- Updated dependencies [0e0a46c]
  - @croco/billing-core@1.0.0
