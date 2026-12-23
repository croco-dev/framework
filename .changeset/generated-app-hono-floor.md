---
"create-croco-app": patch
---

The Node RSC web add-on raises its minimum hono version from `^4.13.27` to `^4.13.28` and its minimum @hono/node-server version from `^1.19.17` to `^1.19.20`, so a generated app that resolves the lowest allowed versions gets the HEAD body cancellation, `validator()` and serve-static fixes (GHSA-mw99-gmf7-9h45, GHSA-fp85-3h2p-83r3, GHSA-c3fr-c59r-vjqg, GHSA-v2xw-v38h-4hcm, GHSA-2qhq-466j-6xf6, GHSA-9p9w-j23h-x3px).
