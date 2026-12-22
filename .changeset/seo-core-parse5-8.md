---
"@croco/seo-core": patch
---

Public page inspection parses HTML with parse5 8.1.1 instead of 7.3.0, so a response containing two consecutive lone low surrogates is inspected instead of throwing a `RangeError` (GHSA-wp8c-jm64-5g84). parse5 8 is ESM-only; the CommonJS build of `@croco/seo-core` loads it through Node.js `require(esm)`, which the supported Node.js 24 runtime provides.
