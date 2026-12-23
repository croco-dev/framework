---
"create-croco-app": patch
---

Generated Cloudflare Workers apps now pin smol-toml 1.9.1 for the Cron check script, which removes the quadratic-time parsing path (GHSA-r4xh-jqrq-34v2), and the Node RSC web add-on raises its minimum hono version from `^4.12.34` to `^4.13.27`, the range the Croco packages declare.
