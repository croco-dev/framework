---
"@croco/engagement-core": patch
"@croco/execution-core": minor
---

Retry a saved campaign schedule after its scheduled time without creating another execution or accepting a different schedule for the same snapshot. Custom execution managers can implement `ExecutionIdempotencyLookupManager` to support this recovery without changing the existing `ExecutionManager` contract.
