---
"@croco/telemetry-api": patch
---

Let repeated and concurrent traversals of a plain AsyncIterable returned by `@Trace` consume the full sequence independently. Each distinct source iterator gets its own span and is cleaned up at most once.
