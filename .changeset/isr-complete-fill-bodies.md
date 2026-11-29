---
"@croco/meta-vite": patch
---

- fix(meta-vite): store an ISR response only after its body completes. A cache miss now returns once the whole body is ready instead of streaming it, including streamed RenderServer pages with deferred regions; responses that ISR does not store still stream. When the body fails or the request that started the fill disconnects first, nothing is stored, that request receives a 503 with `Cache-Control: no-store`, and live waiters join one replacement fill. With `RedisCacheStoreAdapter`, such a failure no longer rejects every waiter.
