---
"@croco/problems-core": patch
"@croco/ratelimit-core": patch
"@croco/ratelimit-upstash": patch
---

Reject incompatible rate-limit store and policy algorithms, including when fail-open is enabled.

Document how to correct `ratelimit/invalid-policy` and classify `ratelimit-upstash/invalid-policy` as non-retryable in the Problem registry, matching the provider's existing `retryable: false` response.
