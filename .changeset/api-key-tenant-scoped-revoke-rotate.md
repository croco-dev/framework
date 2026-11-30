---
"@croco/auth-core": minor
---

- fix(auth-core)!: `ApiKeyManager.revoke()` and `ApiKeyManager.rotate()` now require the caller's tenant and only act on keys of that tenant. Before, both methods took only a key id, so a caller could revoke another tenant's key, or rotate it and receive a working replacement key with that tenant's permissions, rate limit and allowed IPs.

  A key that belongs to another tenant now gets the same result as a key that does not exist: `revoke()` returns `{}` without revoking anything or publishing `ApiKeyRevokedEvent`, and `rotate()` throws `ApiKeyNotFoundProblem` (`API_KEY_NOT_FOUND`) before any replacement key is created, including when the same idempotency key is retried. The existing key stays active.

  Breaking signature change. Pass the tenant of the authenticated caller (not a value from the request body) as the new first argument:

  ```ts
  // before
  await manager.revoke(keyId);
  await manager.rotate(keyId, { idempotencyKey });

  // after
  await manager.revoke(tenantId, keyId);
  await manager.rotate(tenantId, keyId, { idempotencyKey });
  ```
