---
"@croco/framework-context": patch
---

Keep implicit component registration and successful validation from formatting source stacks until diagnostics are requested. Diagnostic locations retain the original registration caller and working directory, and repeated reads reuse the resolved location.
