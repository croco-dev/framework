---
"@croco/ratelimit-core": patch
---

Enforce `@RateLimit` on REST and tRPC handlers when another method decorator, such as `@Trace` or `@Retryable`, replaces the decorated method. An undecorated override in a subclass still does not inherit the parent's limit.
