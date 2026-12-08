---
"@croco/rpc-codegen": patch
---

Generated RPC clients return `undefined` for successful HEAD requests and preserve the HTTP response in Result calls. Regenerate clients to pick up the corrected return types.
