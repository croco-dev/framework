---
"@croco/cli": patch
---

Generated usage dashboard endpoints now return the declared `CROCO_CLI_USAGE_DASHBOARD_004` Problem when the metering provider throws or rejects. Server-side callers retain the original provider error as the cause without exposing it in the HTTP response. Regenerate an existing dashboard to apply the fix.
