---
"@croco/cli": patch
"create-croco-app": patch
---

fix(cli): emit strict-contract CRUD controllers from make controller and create domain

Include `@croco/repository-core` and domain controllers in SaaS scaffold contract checks so `croco create domain` passes strict `contract:check` without manual manifest or script edits.
