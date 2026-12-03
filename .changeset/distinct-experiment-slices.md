---
"@croco/metrics-core": patch
"@croco/admin-core": patch
"@croco/admin-react": patch
---

Experiment reviews keep each variant and typed pre-treatment attribute value in its own slice. The admin console keeps all slice rows visible even when their labels match. Consumers can enumerate `slices.cells` to read the results. Keys for typed or delimiter-containing values may differ from earlier releases.
