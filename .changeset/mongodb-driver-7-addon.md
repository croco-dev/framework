---
"create-croco-app": patch
---

Generated MongoDB providers depend on the MongoDB Node.js driver `^7.10.1` instead of `^6.0.0`, so new applications no longer install a driver that accepts SRV records redirecting connections outside the expected domain. The generated `MongoDbProvider` only uses `MongoClient`, `connect()`, `db()` and `close()`, which keep their behavior in driver 7; driver 7 requires Node.js 20.19.0 or later.

Only newly generated applications receive driver 7. Existing applications keep their own dependency ranges: update `mongodb` in `libs/shared/provider-mongodb/package.json` to `^7.10.1` and review the driver 7 release notes for any MongoDB APIs the application uses beyond the generated provider.
