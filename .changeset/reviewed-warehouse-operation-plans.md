---
"@croco/cli": minor
"@croco/migration-runner": minor
"@croco/problems-core": patch
"@croco/warehouse-tooling": minor
"create-croco-app": patch
---

Apply reviewed PostgreSQL warehouse changes with `croco data apply`. Operations use the approved files and catalog fingerprints, and durable receipts let operators reconcile interrupted plans without replaying an unconfirmed concurrent index build.
