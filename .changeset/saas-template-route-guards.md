---
"create-croco-app": minor
"@croco/problems-core": patch
---

Newly generated `saas` and `ai-saas` API servers no longer serve operator and AI routes to unauthenticated callers.

- `/ops/jobs` (list, show, logs, cancel, replay) and `/ops/diagnostics` require a principal authenticated by the selected profile's auth provider and holding the `admin` role. Missing or invalid credentials answer `401` (`UNAUTHORIZED`); an authenticated principal without the role answers `403` (`FORBIDDEN`). `/ops/health` stays public for load balancer and Kubernetes probes.
- `/ai/generate`, `/ai/usage` and `/ai/invocations` require an authenticated principal that is a member of the tenant named by `x-tenant-id`. Non-members, principals bound to another tenant and unknown tenants all receive the same `403` (`ai-saas/tenant-access-denied`), so the response does not reveal which tenants exist.
- With the `saas-node-postgres` profile the operator role is the Better Auth admin plugin `role`. Profiles whose auth provider does not report `admin` (for example Clerk's tenant-scoped `org:admin`) keep the operator routes closed until the app maps its operator claim to `admin`; profiles without an auth provider answer `401`.
- The route contracts of the guarded routes declare these Problems, so the generated OpenAPI document and RPC client describe the `401` and `403` responses.
- `createCrocoApp` and `createSaasCompositionRoot` accept `authProvider` in `zero-credential` mode only, so tests and smoke scripts inject a principal in code (`apps/api-server/src/demo/fixtureAuth.ts`). Without it every guarded route answers `401`; there is no environment switch that disables the guards.

Apps generated before this release are unchanged. To add the same protection, copy `apps/api-server/src/routeAccess.ts` from a newly generated app, add `@UseGuards(ApplicationAuthGuard, ApplicationRolesGuard)` with `@Roles(OPERATOR_ROLE)` on each `JobsController` method and on `OperationsController.diagnostics`, add `@UseGuards(ApplicationAuthGuard)` to `AiController`, copy `AiSaasService.authorizeTenant` from a newly generated `aiSaas.ts`, and in `generate`, `usage` and `invocations` take a `@User() principal: AuthUser` parameter and pass `await service.authorizeTenant(principal, tenantId)` to the service instead of the raw `x-tenant-id` value.

The Problem registry in `@croco/problems-core` gains the `ai-saas/tenant-access-denied` entry.
