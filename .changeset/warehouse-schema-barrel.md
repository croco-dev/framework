---
"@croco/warehouse-tooling": patch
---

Reject owned PostgreSQL model names that collide with `schema/index.ts` regardless of case. Rename these models before generation. External models can still use `index`.
