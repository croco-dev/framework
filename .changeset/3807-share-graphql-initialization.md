---
"@croco/transports-graphql": patch
---

Share one schema compilation and Yoga initialization when `GraphQLServer.initialize()`
and `start()` overlap. A failed attempt rejects its callers and allows a later retry.
