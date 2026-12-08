---
"@croco/transports-graphql": patch
"@croco/problems-core": patch
---

`GraphQLServer.stop()` closes the Node listener and awaits Yoga plugin disposal, including when the application only initialized a standalone handler. A restart initializes a fresh Yoga runtime with the configured plugins. Plugins that own single-use resources need a new server with fresh plugin objects.

The Problem registry describes how to recover from `transports-graphql/yoga-disposal-failed`.
