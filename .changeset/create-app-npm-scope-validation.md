---
"create-croco-app": patch
---

Reject package scopes that are not valid npm scopes before generating any files. The scope is written into generated package scripts and Dockerfile commands, so values such as `@acme;echo`, `@Acme`, or `@acme/api` now fail with `create-croco-app/invalid-cli-option` on the CLI, in the interactive prompt, and through `generate()`.
