---
"@croco/features-core": patch
---

Allow the in-memory policy store to list and reclaim failed schedules when they are due, so a transient publication failure can be retried within the existing execution budget.
