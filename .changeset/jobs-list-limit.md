---
"@croco/cli": patch
---

Reject empty, zero, or invalid `jobs list --limit` values before sending a request. Omit `--limit` to use the server default.
