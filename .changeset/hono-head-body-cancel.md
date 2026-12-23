---
"@croco/preset-lambda": patch
"@croco/preset-node": patch
"@croco/transports-http": patch
---

Require Hono 4.13.28 so HTTP hosts and the Lambda adapter resolve the release that cancels the response body of a HEAD request, bounds `validator()` Content-Type parsing and escapes Promise roots in `hono/jsx/dom/server` (GHSA-mw99-gmf7-9h45, GHSA-fp85-3h2p-83r3, GHSA-c3fr-c59r-vjqg). The Node HTTP transport and Node Host also raise their minimum @hono/node-server version from `^1.19.17` to `^1.19.20`, the first 1.x release that fixes the serve-static, Host header, dot-segment and response error advisories (GHSA-v2xw-v38h-4hcm, GHSA-vpwj-rpc9-pr89, GHSA-2qhq-466j-6xf6, GHSA-2vv2-chgx-hvvc, GHSA-9p9w-j23h-x3px, GHSA-fc93-c74h-77mv).
