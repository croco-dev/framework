---
"@croco/promotions-core": patch
"@croco/promotions-drizzle": patch
"@croco/problems-core": patch
---

Allow pending claim recovery to continue beyond the first page, even when earlier fulfillment outcomes remain unknown. The in-memory and PostgreSQL stores use the same creation-time and claim-ID order. Custom stores can support continuation through `PromotionStore.listClaimsPage`.
