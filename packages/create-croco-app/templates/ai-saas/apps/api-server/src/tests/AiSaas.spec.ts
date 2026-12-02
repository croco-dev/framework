import { rm } from "node:fs/promises";

import { RuntimeContainer as Container, Token } from "@croco/framework-context";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AiRateLimitExceededProblem, AiTenantRequiredProblem } from "../aiProblems";
import { createCrocoApp } from "../app";
import {
  AI_PLAN_CATALOG,
  AI_SAAS_RUNTIME_TOKEN,
  buildAiIdempotencyKey,
  createAiSaasRuntime,
  DEFAULT_AI_MODEL_ID,
  getAiProviderProfile,
  runAiSaasDemoFlow,
  seedAiSaasTenant,
} from "../aiSaas";
import { assertAiSaasSmokeContract } from "../demo/aiSmokeContract";
import { createFixtureAuthProvider, fixtureAuthorization } from "../demo/fixtureAuth";
import { SAAS_DEMO_ENDPOINTS_ENABLED_ENV } from "../providerProfiles";

const DEMO_MEMBER = { id: "user_member", roles: ["user"], permissions: [] };
const OUTSIDER = { id: "user_outsider", roles: ["user"], permissions: [] };

const usageStateDirectory = vi.hoisted(() => {
  const environmentName = "CROCO_DEMO_USAGE_STATE_DIR";
  const previous = process.env[environmentName];
  const temporaryRoot = process.env.TEMP ?? process.env.TMP ?? process.env.TMPDIR ?? "/tmp";
  const directory = `${temporaryRoot}/croco-ai-saas-${process.pid}-${Date.now()}`;
  process.env[environmentName] = directory;
  return { directory, previous };
});

afterAll(async () => {
  try {
    await rm(usageStateDirectory.directory, { force: true, recursive: true });
  } finally {
    restoreEnvironment("CROCO_DEMO_USAGE_STATE_DIR", usageStateDirectory.previous);
  }
});

describe("AI SaaS generated baseline", () => {
  beforeEach(() => {
    Container.reset();
  });

  it("generates deterministic text and records canonical token and cost usage", async () => {
    const snapshot = await runAiSaasDemoFlow(createAiSaasRuntime());

    if (snapshot.generation.usage.state !== "known") throw new Error("Expected known demo usage");
    expect(snapshot.generation.modelId).toBe(DEFAULT_AI_MODEL_ID);
    expect(snapshot.generation.usage.inputTokens).toBeGreaterThan(0);
    expect(snapshot.generation.usage.outputTokens).toBeGreaterThan(0);
    expect(snapshot.generation.costUsd).toBeGreaterThan(0);
    expect(snapshot.usage.usage.promptTokens).toBe(snapshot.generation.usage.inputTokens);
    expect(snapshot.usage.usage.completionTokens).toBe(snapshot.generation.usage.outputTokens);
    expect(snapshot.usage.usage.costUsd).toBe(snapshot.generation.costUsd);
    expect(snapshot.generation.idempotencyKey).toBe(
      buildAiIdempotencyKey(snapshot.tenant.id, snapshot.request.id),
    );
    expect(() => assertAiSaasSmokeContract(snapshot)).not.toThrow();
  });

  it("keeps eval logs redacted by default", async () => {
    const snapshot = await runAiSaasDemoFlow(createAiSaasRuntime());

    expect(snapshot.evalLog.last.promptMetadata).toMatchObject({
      length: snapshot.request.promptLength,
      rawPromptStored: false,
    });
    expect(snapshot.evalLog.last.responseMetadata).toMatchObject({
      length: snapshot.generation.text.length,
      rawResponseStored: false,
    });
  });

  it("rejects configured quota exhaustion with an explicit Problem", async () => {
    const snapshot = await runAiSaasDemoFlow(createAiSaasRuntime());

    expect(snapshot.quotaFailure).toMatchObject({
      code: "ai-saas/quota-exceeded",
      planId: "free",
    });
  });

  it("rejects configured rate-limit exhaustion with an explicit Problem", async () => {
    const runtime = createAiSaasRuntime();
    const seeded = await seedAiSaasTenant(runtime, "pro", "ai-rate-limit");

    for (let index = 0; index < AI_PLAN_CATALOG.pro.rateLimitPerMinute; index += 1) {
      await runtime.service.generateText({
        tenantId: seeded.tenant.id,
        requestId: `rate-limit-${index}`,
        prompt: "Draft a short tenant onboarding email.",
        modelId: DEFAULT_AI_MODEL_ID,
      });
    }

    await expect(
      runtime.service.generateText({
        tenantId: seeded.tenant.id,
        requestId: "rate-limit-rejected",
        prompt: "Draft a short tenant onboarding email.",
        modelId: DEFAULT_AI_MODEL_ID,
      }),
    ).rejects.toBeInstanceOf(AiRateLimitExceededProblem);
  });

  it("requires tenant identity before generating", async () => {
    const runtime = createAiSaasRuntime();

    await expect(
      runtime.service.generateText({
        tenantId: undefined,
        requestId: "missing-tenant",
        prompt: "Hello",
      }),
    ).rejects.toBeInstanceOf(AiTenantRequiredProblem);
  });

  it("serves AI routes only to authenticated members of the requested tenant", async () => {
    const app = await createCrocoApp({
      profileMode: "zero-credential",
      authProvider: createFixtureAuthProvider([
        DEMO_MEMBER,
        OUTSIDER,
        { ...DEMO_MEMBER, id: "user_member_bound", tenantId: "tenant_elsewhere" },
      ]),
    });

    try {
      const runtime = app.applicationRuntime.get(AI_SAAS_RUNTIME_TOKEN);
      const { tenant } = await seedAiSaasTenant(runtime, "team", "ai-route-access");
      await runtime.saasRuntime.membershipManager.addMember(
        tenant.id,
        DEMO_MEMBER.id,
        "member",
        `ai-route-access:${tenant.id}:${DEMO_MEMBER.id}`,
      );
      await runtime.saasRuntime.membershipManager.addMember(
        tenant.id,
        "user_member_bound",
        "member",
        `ai-route-access:${tenant.id}:user_member_bound`,
      );
      const routes = [
        { method: "POST", path: "/ai/generate" },
        { method: "GET", path: "/ai/usage" },
        { method: "GET", path: "/ai/invocations" },
      ] as const;
      const request = (
        route: (typeof routes)[number],
        tenantId: string,
        headers: Record<string, string> = {},
      ) =>
        new Request(`http://localhost${route.path}`, {
          method: route.method,
          headers: { "content-type": "application/json", "x-tenant-id": tenantId, ...headers },
          ...(route.method === "POST"
            ? {
                body: JSON.stringify({
                  requestId: "ai-route-access",
                  prompt: "Draft a short tenant onboarding email.",
                }),
              }
            : {}),
        });

      for (const route of routes) {
        const label = `${route.method} ${route.path}`;
        const anonymous = await app.fetch(request(route, tenant.id));
        expect(anonymous.status, label).toBe(401);
        expect(anonymous.headers.get("content-type")).toContain("application/problem+json");
        expect(await anonymous.json()).toMatchObject({ code: "UNAUTHORIZED" });

        const denials = await Promise.all([
          app.fetch(request(route, tenant.id, fixtureAuthorization(OUTSIDER))),
          app.fetch(request(route, "tenant_missing", fixtureAuthorization(OUTSIDER))),
          app.fetch(request(route, "tenant_missing", fixtureAuthorization(DEMO_MEMBER))),
          app.fetch(request(route, tenant.id, { authorization: "Bearer user_member_bound" })),
        ]);
        const bodies = await Promise.all(denials.map((response) => response.json()));
        for (const [index, response] of denials.entries()) {
          expect(response.status, `${label} denial ${index}`).toBe(403);
          expect(bodies[index]).toMatchObject({ code: "ai-saas/tenant-access-denied" });
          expect(bodies[index].detail).toBe(bodies[0].detail);
        }
      }

      const usage = await app.fetch(
        request(routes[1], tenant.id, fixtureAuthorization(DEMO_MEMBER)),
      );
      expect(usage.status).toBe(200);
      expect(await usage.json()).toMatchObject({ tenantId: tenant.id });
      const invocations = await app.fetch(
        request(routes[2], tenant.id, fixtureAuthorization(DEMO_MEMBER)),
      );
      expect(invocations.status).toBe(200);
    } finally {
      await app.disposeApplicationRuntime();
    }
  }, 90_000);

  it("exposes provider adapter seams without requiring live credentials", async () => {
    const runtime = createAiSaasRuntime();
    await seedAiSaasTenant(runtime, "team", "provider-seam");

    expect(getAiProviderProfile("in-memory")).toMatchObject({
      status: "supported",
      env: expect.arrayContaining(["AI_DEFAULT_MODEL_ID"]),
    });
    expect(getAiProviderProfile("openai")).toMatchObject({
      status: "supported",
      packages: expect.arrayContaining(["openai"]),
    });
  });

  it("serves AI routes from the application-scoped SaaS provider graph", async () => {
    const previousDemo = process.env[SAAS_DEMO_ENDPOINTS_ENABLED_ENV];
    process.env[SAAS_DEMO_ENDPOINTS_ENABLED_ENV] = "true";
    let app: Awaited<ReturnType<typeof createCrocoApp>> | undefined;

    try {
      app = await createCrocoApp({
        profileMode: "zero-credential",
        authProvider: createFixtureAuthProvider([DEMO_MEMBER]),
      });
      const seedResponse = await app.fetch(
        new Request("http://localhost/saas/demo/seed", { method: "POST" }),
      );
      expect(seedResponse.status).toBe(200);
      const seed = (await seedResponse.json()) as { readonly tenant: { readonly id: string } };
      const generateResponse = await app.fetch(
        new Request("http://localhost/ai/generate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-tenant-id": seed.tenant.id,
            ...fixtureAuthorization(DEMO_MEMBER),
          },
          body: JSON.stringify({
            requestId: "application-scoped-ai-route",
            prompt: "Draft a short tenant onboarding email.",
          }),
        }),
      );
      const applicationAiRuntime = app.applicationRuntime.get(AI_SAAS_RUNTIME_TOKEN);

      expect(AI_SAAS_RUNTIME_TOKEN).toBeInstanceOf(Token);
      expect(app.applicationRuntime.get(AI_SAAS_RUNTIME_TOKEN)).toBe(applicationAiRuntime);
      expect(generateResponse.status).toBe(200);
      await expect(
        applicationAiRuntime.service.listInvocationLogs(seed.tenant.id),
      ).resolves.toHaveLength(1);

      const secondSeedResponse = await app.fetch(
        new Request("http://localhost/saas/demo/seed", { method: "POST" }),
      );
      expect(secondSeedResponse.status).toBe(200);
      const secondSeed = (await secondSeedResponse.json()) as {
        readonly tenant: { readonly id: string };
      };
      const secondGenerateResponse = await app.fetch(
        new Request("http://localhost/ai/generate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-tenant-id": secondSeed.tenant.id,
            ...fixtureAuthorization(DEMO_MEMBER),
          },
          body: JSON.stringify({
            requestId: "application-scoped-ai-route-after-reset",
            prompt: "Draft a second tenant onboarding email.",
          }),
        }),
      );
      expect(secondGenerateResponse.status).toBe(200);
      const replacementAiRuntime = app.applicationRuntime.get(AI_SAAS_RUNTIME_TOKEN);
      expect(replacementAiRuntime).not.toBe(applicationAiRuntime);
      await expect(
        replacementAiRuntime.service.listInvocationLogs(secondSeed.tenant.id),
      ).resolves.toHaveLength(1);
      await expect(
        applicationAiRuntime.service.listInvocationLogs(seed.tenant.id),
      ).resolves.toHaveLength(1);
    } finally {
      try {
        await app?.disposeApplicationRuntime();
      } finally {
        restoreEnvironment(SAAS_DEMO_ENDPOINTS_ENABLED_ENV, previousDemo);
      }
    }
  }, 90_000);
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
