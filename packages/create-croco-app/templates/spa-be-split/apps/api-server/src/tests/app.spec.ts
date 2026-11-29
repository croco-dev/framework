import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Component, Container } from "@croco/framework-context";
import type { Guard } from "@croco/framework-context";
import { Controller, Get, UseGuards } from "@croco/protocols-rest";
import type { ExecutionContext } from "@croco/protocols-rest";
import { createCrocoApp } from "../app";
import { getUserAuditEntries, resetUserRuntimeForTests } from "../users";

const protectedRouteToken = "generated-smoke-token";

@Component()
class ProtectedRouteGuard implements Guard<ExecutionContext> {
  canActivate(context: ExecutionContext): boolean {
    return context.getRequest().headers.get("authorization") === `Bearer ${protectedRouteToken}`;
  }
}

@Component()
@Controller("/protected-smoke")
class ProtectedSmokeController {
  @Get()
  @UseGuards(ProtectedRouteGuard)
  read() {
    return { ok: true };
  }
}

class MissingProviderGuard implements Guard<ExecutionContext> {
  canActivate(): boolean {
    return true;
  }
}

@Controller("/missing-provider-smoke")
@UseGuards(MissingProviderGuard)
class MissingProviderController {
  @Get()
  @UseGuards(MissingProviderGuard)
  read() {
    return { ok: true };
  }
}

describe("API server", () => {
  beforeEach(() => {
    resetUserRuntimeForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves users through the operational app", async () => {
    const app = createCrocoApp();

    const response = await app.fetch(new Request("http://localhost/users"));
    const users = (await response.json()) as Array<{ id: string; name: string }>;

    expect(response.status).toBe(200);
    expect(users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "user-1",
          name: "Ada Lovelace",
        }),
      ]),
    );
    expect(users).toHaveLength(2);
  });

  it("stores and publishes both users created in the same millisecond", async () => {
    const app = createCrocoApp();
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const inputs = [
      { name: "Katherine Johnson", email: "katherine@example.com" },
      { name: "Dorothy Vaughan", email: "dorothy@example.com" },
    ];

    const users = await Promise.all(
      inputs.map(async (input) => {
        const response = await app.fetch(
          new Request("http://localhost/users", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
          }),
        );
        const user = await response.json();

        expect(response.status, JSON.stringify(user)).toBe(200);
        expect(user).toMatchObject({ ...input, id: expect.any(String) });
        return user;
      }),
    );

    const ids = users.map(({ id }) => id);
    expect(new Set(ids).size).toBe(inputs.length);
    for (const user of users) {
      const response = await app.fetch(new Request(`http://localhost/users/${user.id}`));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(user);
    }
    expect(getUserAuditEntries()).toHaveLength(inputs.length);
    expect(getUserAuditEntries()).toEqual(expect.arrayContaining(ids));
  });

  it("returns RFC 7807 Problem details for missing users", async () => {
    const app = createCrocoApp();
    const response = await app.fetch(new Request("http://localhost/users/missing"));
    const problem = await response.json();

    expect(response.status).toBe(404);
    expect(problem).toEqual(
      expect.objectContaining({
        status: 404,
        code: "starter/user-not-found",
      }),
    );
  });

  it("requires credentials for a protected route", async () => {
    Container.register(ProtectedRouteGuard, "singleton");
    Container.register(ProtectedSmokeController, "singleton");
    const app = createCrocoApp({ extraControllers: [ProtectedSmokeController] });

    const denied = await app.fetch(new Request("http://localhost/protected-smoke"));
    const deniedProblem = await denied.json();
    const allowed = await app.fetch(
      new Request("http://localhost/protected-smoke", {
        headers: { authorization: `Bearer ${protectedRouteToken}` },
      }),
    );
    const allowedBody = await allowed.json();

    expect(denied.status).toBe(403);
    expect(deniedProblem).toEqual(
      expect.objectContaining({
        status: 403,
        code: "ACCESS_DENIED",
      }),
    );
    expect(allowed.status).toBe(200);
    expect(allowedBody).toEqual({ ok: true });
  });

  it("re-enters the application scope for retained host callbacks and fences disposal", async () => {
    let observedScopeId: string | undefined;
    const app = createCrocoApp({
      extraMiddlewares: [
        async (_context, next) => {
          observedScopeId = Container.getActiveScopeId();
          await next();
        },
      ],
    });
    const hostCallback = app.getHono().fetch.bind(app.getHono());

    const response = await hostCallback(new Request("http://localhost/users"));

    expect(response.status).toBe(200);
    expect(observedScopeId).toBe(app.applicationRuntime.scopeId);

    await app.disposeApplicationRuntime();

    expect(() => hostCallback(new Request("http://localhost/users"))).toThrow(
      "has already been disposed",
    );
  });

  it("reports an unregistered template provider during bootstrap", () => {
    const previousDiValidation = process.env.CROCO_HTTP_DI_VALIDATION;
    process.env.CROCO_HTTP_DI_VALIDATION = "enforce";

    try {
      const app = createCrocoApp({ extraControllers: [MissingProviderController] });

      let error: unknown;
      try {
        app.lambdaHandler();
      } catch (caught) {
        error = caught;
      }

      expect(error).toMatchObject({
        code: "transports-http/di-bootstrap-validation",
        extensions: {
          diagnostics: expect.arrayContaining([
            expect.objectContaining({
              code: "transports-http/di-missing-provider",
              provider: "MissingProviderGuard",
              usages: ["guard MissingProviderGuard for GET /missing-provider-smoke"],
            }),
          ]),
        },
      });
    } finally {
      if (previousDiValidation === undefined) {
        delete process.env.CROCO_HTTP_DI_VALIDATION;
      } else {
        process.env.CROCO_HTTP_DI_VALIDATION = previousDiValidation;
      }
    }
  });
});
