---
"@croco/features-core": patch
---

Reject display timestamps before admission. Shared receipt stores must retain `admittedAtMs` on admitted receipts. Drain reports for older receipts before upgrading; reports without an admission time now fail with `features/experiment/unavailable`.
