---
"create-croco-app": patch
---

Generated workspaces pin `pnpm@12.30.1` instead of `pnpm@12.7.0`, and the Kubernetes API server Dockerfile installs the same release, keeping new applications off pnpm releases affected by GHSA-jg5c-8mvg-5wph.
