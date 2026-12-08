---
"@croco/rpc-codegen": major
---

Generated RPC clients return `undefined` for successful HEAD requests. Result calls retain the original HTTP response. Regenerate clients and remove reads from the former response data. Use the Result response for status and headers.
