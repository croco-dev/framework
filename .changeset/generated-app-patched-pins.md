---
"create-croco-app": patch
---

Generated Cloudflare Workers apps now pin smol-toml 1.9.1 for the Cron check script, which removes the quadratic-time parsing path (GHSA-r4xh-jqrq-34v2), and the Node RSC web add-on requests hono `^4.13.27`, above the ranges of the Hono 4.13.15 and earlier advisories.
