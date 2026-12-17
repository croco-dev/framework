---
"@croco/openapi-spec": patch
---

Update the OpenAPI lint and client generation tools used by the package tests to @redocly/cli 2.94.0 and orval 8.53.0. Their previous dependency trees carried advisories for @faker-js/faker, DOMPurify, undici and ws. The published package and its runtime dependencies are unchanged.
