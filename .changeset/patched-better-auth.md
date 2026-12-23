---
"@croco/auth-better-auth": patch
---

Require Better Auth 1.7.31 so the provider resolves the release that stops phone numbers from being claimed before they are verified (GHSA-q747-mqgr-4gh7). The Croco factory enables only the bearer and admin plugins; the default admin role already includes the new `user:set-phone` permission.
