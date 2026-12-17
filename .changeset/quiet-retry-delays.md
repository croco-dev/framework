---
"@croco/retry-core": patch
---

Concurrent retries sharing an ExponentialBackoff now wait for the delay approved by their own hooks and Lambda timeout guard. Custom policies can use the optional third argument to wait to receive that delay.
