---
"@croco/transports-http": patch
---

- fix(transports-http): compare the token sent to `/diagnostics`, `/health/diagnostics` and `/dev/inspector` with the configured token in constant time when `exposure: "token"` is used. The comparison no longer stops at the first differing character or on a length mismatch. Which requests are accepted and rejected is unchanged: only the exact configured token is accepted, and a missing header or an empty configured token is still rejected.
