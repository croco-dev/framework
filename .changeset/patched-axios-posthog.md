---
"@croco/integrations-posthog": patch
---

Pin the integration's direct Axios dependency to 1.22.0, which fixes GHSA-6746-99mh-37fc. `posthog-node` declares its own `axios: ^1.8.2` range and uses Axios only when no global `fetch` exists, which Node 24 always provides. An application lockfile can keep an older Axios under `posthog-node`; refresh it (for example `pnpm update --depth 99 axios`) so that copy also resolves 1.21.0 or later.
