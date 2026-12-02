---
"@croco/admin-generated": patch
---

Preserve optional object fields through readonly and nullable Zod wrappers in generated admin request and response types. Defaulted fields can still be omitted from requests, and required keys stay required even when their values can be undefined.
