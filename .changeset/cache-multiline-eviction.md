---
"@croco/cache-core": patch
---

Fix wildcard eviction in `InMemoryCacheStore` so keys containing line terminators no longer retain stale values or let pending loads restore them after invalidation.
