---
"@croco/transports-http": patch
---

- fix(transports-http): apply the app's configured rate limit to `/diagnostics`, `/health/diagnostics` and `/dev/inspector` when they use `token` or `custom` exposure, so wrong tokens are counted and answered with `429` once the limit is reached
