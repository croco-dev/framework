---
"@croco/billing-core": patch
"@croco/billing-drizzle": patch
---

Keep subscription lifecycle reconciliation batches moving when another command fails or holds an event delivery lease. Batch retries wait 30 seconds after a failure and prioritize eligible commands whose last update is oldest.

Upgrade both packages together for PostgreSQL. Custom stores must honor the retry cutoff argument to provide the new batch behavior.
