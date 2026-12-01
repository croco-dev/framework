---
"@croco/framework-context": patch
---

Keep component registration fast by deferring stack formatting until source-location diagnostics are read, while retaining the original registration caller.
