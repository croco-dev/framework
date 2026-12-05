---
"@croco/frontend-problems": patch
---

Return a typed external failure with the original cause when a required JSON response body cannot be read. Request cancellations still reject with the original AbortError.
