---
"@croco/engagement-core": patch
"@croco/execution-core": minor
"@croco/etl-core": patch
---

Retry a saved campaign schedule after its scheduled time without creating another execution or accepting a different schedule for the same snapshot. Custom `ExecutionManager` implementations must now provide `findMatching()` to look up and validate an idempotent request without creating an execution.
