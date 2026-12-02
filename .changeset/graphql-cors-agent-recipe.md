---
"create-croco-app": patch
---

Update the bundled agent recipe for GraphQL endpoints: `cors` now has to list the browser origins that need cross-origin access, because `@croco/transports-graphql` no longer grants it when the option is omitted.
