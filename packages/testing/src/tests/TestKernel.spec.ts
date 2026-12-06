import "reflect-metadata";
import { EventBusConfig } from "@croco/events-core";
import {
  Container,
  Context,
  defineGeneratedDiGraph,
  ShutdownManager,
  Token,
} from "@croco/framework-context";
import { createApplicationRuntime } from "@croco/framework-module";
import { Controller, Get, Post } from "@croco/protocols-rest";
import { Problem, ProblemCategory } from "@croco/problems-core";
import {
  createApp,
  declareSecurityMiddlewareCapabilities,
  type MiddlewareFunction,
  type LambdaEvent,
} from "@croco/transports-http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTestKernel,
  createTestingTransactionContext,
  fixedClock,
  seededIds,
  TestKernelDisposalProblem,
  TestKernelDisposedProblem,
  TestKernelLeakProblem,
  type TestKernelOptions,
  TestKernelResourceFidelityProblem,
  TestKernelResourceNotFoundProblem,
  TestKernelValidationProblem,
  type TestResource,
} from "../index";
import type { StartedTestResource, TestKernel } from "../index";

class KernelValueService {
  constructor(readonly value: string) {}
}

type FakeResourceConnection = {
  readonly identity: string;
};

const FAKE_RESOURCE_CONNECTION = new Token<FakeResourceConnection>(
  "testing.fake-resource-connection",
);

function fakeResource(
  id: string,
  mode: "rollback" | "commit" | "migration",
  lifecycle: string[] = [],
): TestResource<FakeResourceConnection> {
  const fidelity = {
    id,
    image: "example.invalid/resource@sha256:abc",
    isolation: "database-per-worker",
    kind: "fake",
    mode,
  } as const;

  return {
    fidelityHint: fidelity,
    id,
    async start(context) {
      lifecycle.push(`resource:${id}:start`);
      const connection = { identity: `${context.workerId}:${context.testId}` };
      context.register(FAKE_RESOURCE_CONNECTION, connection);
      return {
        connection,
        diagnostics: [
          {
            logs: [`started ${id}`],
            message: "resource is healthy",
            stage: "health-check",
            status: "passed",
          },
        ],
        dispose: () => {
          lifecycle.push(`resource:${id}:dispose`);
        },
        fidelity,
      };
    },
  };
}

class DecoratedKernelService {
  readonly identity = {};
}

@Controller("/kernel")
class KernelController {
  @Get("/value")
  value() {
    return {
      requestId: Context.getRequestId(),
      value: Container.get(KernelValueService).value,
    };
  }
}

@Controller("/upload")
class BodyFidelityController {
  @Post("/")
  upload() {
    return {};
  }
}

class UndecoratedKernelController {}

@Controller("/decorated-kernel")
class DecoratedKernelController {
  constructor(readonly service: DecoratedKernelService) {}

  @Get("/identity")
  identity() {
    return { available: this.service.identity !== undefined };
  }
}

const productionSecurityMiddleware = declareSecurityMiddlewareCapabilities(
  (async (_ctx, next) => await next()) satisfies MiddlewareFunction,
  ["security-headers", "cors", "body-limit", "rate-limit"],
);

const DECORATED_KERNEL_GRAPH = defineGeneratedDiGraph({
  version: "croco.generated-di-graph.v1",
  graphId: "testing.decorated-kernel",
  compilerVersion: "test",
  inputHash: "testing.decorated-kernel.v1",
  providers: [
    {
      token: DecoratedKernelService,
      tokenId: "testing:DecoratedKernelService",
      debugName: "DecoratedKernelService",
      scope: "singleton",
      dependencies: [],
      factory: () => new DecoratedKernelService(),
      sourceLocation: { file: "src/tests/TestKernel.spec.ts" },
    },
    {
      token: DecoratedKernelController,
      tokenId: "testing:DecoratedKernelController",
      debugName: "DecoratedKernelController",
      kind: "rest-controller",
      scope: "singleton",
      dependencies: [
        {
          token: DecoratedKernelService,
          tokenId: "testing:DecoratedKernelService",
          parameterIndex: 0,
        },
      ],
      factory: (resolver) => new DecoratedKernelController(resolver.get(DecoratedKernelService)),
      sourceLocation: { file: "src/tests/TestKernel.spec.ts" },
    },
  ],
  roots: [DecoratedKernelController],
});

function bootstrapProductionApp(value: string) {
  const service = new KernelValueService(value);
  Container.set(KernelValueService, service);
  Container.set(KernelController, new KernelController());

  return createApp({
    controllers: [KernelController],
    diValidation: "enforce",
    middlewares: [productionSecurityMiddleware],
    securityValidation: "enforce",
  });
}

describe("TestKernel", () => {
  beforeEach(() => {
    Container.reset();
    ShutdownManager.reset();
    EventBusConfig.setInstance(new EventBusConfig());
  });

  it("makes application and adapter fidelity options mutually exclusive", () => {
    const bootstrap = () => bootstrapProductionApp("typed-options");
    const applicationOptions: TestKernelOptions = {
      bootstrap,
      fidelity: "application",
    };
    // @ts-expect-error Application fidelity exercises the production app path, not an adapter.
    const invalidOptions: TestKernelOptions = {
      adapter: "lambda",
      bootstrap,
      fidelity: "application",
    };

    expect(applicationOptions.fidelity).toBe("application");
    expect(invalidOptions.adapter).toBe("lambda");
  });

  it("boots the supplied production bootstrap and exposes structured fidelity evidence", async () => {
    let bootstrapCalls = 0;
    const kernel = await createTestKernel({
      bootstrap: () => {
        bootstrapCalls += 1;
        return bootstrapProductionApp("production");
      },
      fidelity: "application",
    });

    const response = await kernel.http.get("/kernel/value");

    expect(bootstrapCalls).toBe(1);
    expect(kernel.fidelity).toEqual({
      boot: "application",
      runtime: "node",
      validation: "production",
    });
    await expect(response.json()).resolves.toMatchObject({
      value: "production",
    });
    expect(kernel.evidence).toEqual([
      {
        fidelity: kernel.fidelity,
        method: "GET",
        path: "/kernel/value",
        status: 200,
      },
    ]);

    await kernel.dispose();
  });

  it("starts typed resources before bootstrap and disposes them after application shutdown once", async () => {
    const lifecycle: string[] = [];
    const resource = fakeResource("database", "commit", lifecycle);
    const kernel = await createTestKernel({
      bootstrap: () => {
        lifecycle.push(`bootstrap:${Container.get(FAKE_RESOURCE_CONNECTION).identity}`);
        ShutdownManager.getInstance().register({
          onShutdown: async () => {
            lifecycle.push("application:shutdown");
          },
        });
        return bootstrapProductionApp("resources");
      },
      dispose: () => {
        lifecycle.push("application:dispose");
      },
      fidelity: "application",
      resources: [resource],
      testId: "test-a",
      workerId: "worker-a",
    });

    expect(kernel.resource(resource)).toEqual({ identity: "worker-a:test-a" });
    expect(kernel.resourceEvidence).toEqual([
      {
        diagnostics: [
          {
            logs: ["started database"],
            message: "resource is healthy",
            stage: "health-check",
            status: "passed",
          },
        ],
        fidelity: {
          id: "database",
          image: "example.invalid/resource@sha256:abc",
          isolation: "database-per-worker",
          kind: "fake",
          mode: "commit",
        },
      },
    ]);

    const firstDisposal = kernel.dispose();
    const secondDisposal = kernel.dispose();
    expect(firstDisposal).toBe(secondDisposal);
    await firstDisposal;
    expect(lifecycle).toEqual([
      "resource:database:start",
      "bootstrap:worker-a:test-a",
      "application:shutdown",
      "application:dispose",
      "resource:database:dispose",
    ]);
  });

  it.each([false, true])(
    "preserves resource disposal receivers and reverse order when bootstrap fails: %s",
    async (bootstrapFails) => {
      const lifecycle: string[] = [];
      const connections = [
        { calls: 0, closed: false },
        { calls: 0, closed: false },
      ];
      const resources = connections.map(
        (connection, index): TestResource<typeof connection> => ({
          id: `receiver-${index}`,
          async start() {
            return {
              connection,
              diagnostics: [],
              fidelity: {
                id: `receiver-${index}`,
                image: "synthetic",
                isolation: "prefix-per-test",
                kind: "fake",
                mode: "commit",
              },
              async dispose(this: StartedTestResource<typeof connection>) {
                await Promise.resolve();
                this.connection.calls += 1;
                this.connection.closed = true;
                lifecycle.push(`receiver-${index}`);
              },
            };
          },
        }),
      );
      const bootstrapFailure = new Error("bootstrap failed");
      const creation = createTestKernel({
        bootstrap: () => {
          if (bootstrapFails) {
            throw bootstrapFailure;
          }
          return bootstrapProductionApp("receivers");
        },
        fidelity: "application",
        resources,
      });

      if (bootstrapFails) {
        await expect(creation).rejects.toBe(bootstrapFailure);
      } else {
        const kernel = await creation;
        const firstDisposal = kernel.dispose();
        expect(kernel.dispose()).toBe(firstDisposal);
        await firstDisposal;
        await kernel.dispose();
      }
      expect(connections).toEqual([
        { calls: 1, closed: true },
        { calls: 1, closed: true },
      ]);
      expect(lifecycle).toEqual(["receiver-1", "receiver-0"]);
    },
  );

  it.each([false, true])(
    "preserves the bootstrap disposal receiver when validation fails: %s",
    async (validationFails) => {
      const wrapper = {
        app: bootstrapProductionApp("wrapper-receiver"),
        calls: 0,
        async dispose() {
          await Promise.resolve();
          this.calls += 1;
        },
      };
      const creation = createTestKernel({
        bootstrap: () => wrapper,
        fidelity: "application",
        ...(validationFails ? { validation: { di: "off" as const } } : {}),
      });

      if (validationFails) {
        await expect(creation).rejects.toBeInstanceOf(TestKernelValidationProblem);
      } else {
        const kernel = await creation;
        await Promise.all([kernel.dispose(), kernel.dispose()]);
      }
      expect(wrapper.calls).toBe(1);
    },
  );

  it("boots isolated application runtimes without process-global resets", async () => {
    const createKernel = async (value: string, lifecycle: string[]) => {
      const service = new KernelValueService(value);
      const runtime = createApplicationRuntime({
        modules: [
          {
            name: "app",
            providers: [
              { provide: KernelValueService, useValue: service },
              { provide: KernelController, useValue: new KernelController() },
            ],
            start: () => {
              lifecycle.push(`start:${Container.get(KernelValueService).value}`);
            },
            shutdown: () => {
              lifecycle.push(`shutdown:${Container.get(KernelValueService).value}`);
            },
          },
        ],
      });

      return createTestKernel({
        applicationRuntime: runtime,
        bootstrap: async () => {
          await runtime.initialize();
          return createApp({
            controllers: [KernelController],
            diValidation: "enforce",
            middlewares: [productionSecurityMiddleware],
            securityValidation: "enforce",
          });
        },
        fidelity: "application",
      });
    };
    const firstLifecycle: string[] = [];
    const secondLifecycle: string[] = [];
    const [first, second] = await Promise.all([
      createKernel("first", firstLifecycle),
      createKernel("second", secondLifecycle),
    ]);

    expect(first.get(KernelValueService).value).toBe("first");
    expect(second.get(KernelValueService).value).toBe("second");
    await expect(
      first.http.get("/kernel/value").then((response) => response.json()),
    ).resolves.toMatchObject({
      value: "first",
    });
    await expect(
      second.http.get("/kernel/value").then((response) => response.json()),
    ).resolves.toMatchObject({
      value: "second",
    });

    await Promise.all([first.dispose(), second.dispose()]);
    expect(firstLifecycle).toEqual(["start:first", "shutdown:first"]);
    expect(secondLifecycle).toEqual(["start:second", "shutdown:second"]);
  });

  it("shuts application modules down before application and resource cleanup", async () => {
    const lifecycle: string[] = [];
    const resource = fakeResource("database", "commit", lifecycle);
    const runtime = createApplicationRuntime({
      modules: [
        {
          name: "app",
          start: () => {
            lifecycle.push(`module:start:${Container.get(FAKE_RESOURCE_CONNECTION).identity}`);
          },
          shutdown: () => {
            lifecycle.push(`module:shutdown:${Container.get(FAKE_RESOURCE_CONNECTION).identity}`);
          },
        },
      ],
    });
    const kernel = await createTestKernel({
      applicationRuntime: runtime,
      bootstrap: async () => {
        await runtime.initialize();
        return bootstrapProductionApp("resource-order");
      },
      dispose: () => {
        lifecycle.push("application:dispose");
      },
      fidelity: "application",
      resources: [resource],
      testId: "test-runtime",
      workerId: "worker-runtime",
    });

    await kernel.dispose();

    expect(lifecycle).toEqual([
      "resource:database:start",
      "module:start:worker-runtime:test-runtime",
      "module:shutdown:worker-runtime:test-runtime",
      "application:dispose",
      "resource:database:dispose",
    ]);
  });

  it("rejects scope-owned cleanup without falling back to global state after runtime disposal", async () => {
    const lifecycle: string[] = [];
    const cleanupToken = new Token<{ cleanupCalls: number; identity: string }>(
      "testing.disposed-runtime-cleanup",
    );
    const globalValue = { cleanupCalls: 0, identity: "global" };
    const scopedValue = { cleanupCalls: 0, identity: "scoped" };
    Container.set(cleanupToken, globalValue);
    const resource: TestResource<FakeResourceConnection> = {
      id: "database",
      async start() {
        lifecycle.push("resource:database:start");
        return {
          connection: { identity: "database" },
          diagnostics: [],
          dispose: () => {
            Container.get(cleanupToken).cleanupCalls += 1;
            lifecycle.push(`resource:database:dispose:${Container.get(cleanupToken).identity}`);
          },
          fidelity: {
            id: "database",
            image: "example.invalid/resource@sha256:abc",
            isolation: "database-per-worker",
            kind: "fake",
            mode: "commit",
          },
        };
      },
    };
    const runtime = createApplicationRuntime({
      modules: [
        {
          name: "app",
          providers: [{ provide: cleanupToken, useValue: scopedValue }],
          shutdown: () => {
            lifecycle.push(`module:shutdown:${Container.get(cleanupToken).identity}`);
          },
        },
      ],
    });
    const eventScopeDisposal = vi.fn();
    const shutdownScopeDisposal = vi.fn();
    vi.spyOn(EventBusConfig, "captureCurrentScopeDisposer").mockReturnValue(eventScopeDisposal);
    vi.spyOn(ShutdownManager, "captureCurrentScopeDisposer").mockReturnValue(shutdownScopeDisposal);
    const kernel = await createTestKernel({
      applicationRuntime: runtime,
      bootstrap: async () => {
        await runtime.initialize();
        return bootstrapProductionApp("disposed-runtime");
      },
      dispose: () => {
        Container.get(cleanupToken).cleanupCalls += 1;
        lifecycle.push(`application:dispose:${Container.get(cleanupToken).identity}`);
      },
      fidelity: "application",
      resources: [resource],
    });

    await runtime.dispose();
    let failure: unknown;
    try {
      await kernel.dispose();
    } catch (error) {
      failure = error;
    }

    expect(lifecycle).toEqual(["resource:database:start", "module:shutdown:scoped"]);
    expect(globalValue.cleanupCalls).toBe(0);
    expect(scopedValue.cleanupCalls).toBe(0);
    expect(eventScopeDisposal).toHaveBeenCalledOnce();
    expect(shutdownScopeDisposal).toHaveBeenCalledOnce();
    expect(failure).toMatchObject({
      code: "testing/test-kernel-disposal-failed",
      extensions: {
        failures: expect.arrayContaining([
          expect.objectContaining({ code: "framework-module/runtime-disposed" }),
        ]),
      },
    });
  });

  it("rejects commit-semantic obligations in rollback mode before application bootstrap", async () => {
    const lifecycle: string[] = [];
    const resource = fakeResource("database", "rollback", lifecycle);
    let bootstrapCalls = 0;

    await expect(
      createTestKernel({
        bootstrap: () => {
          bootstrapCalls += 1;
          return bootstrapProductionApp("not-reached");
        },
        fidelity: "application",
        obligations: [{ kind: "outbox", resource }],
        resources: [resource],
      }),
    ).rejects.toBeInstanceOf(TestKernelResourceFidelityProblem);
    expect(bootstrapCalls).toBe(0);
    expect(lifecycle).toEqual([]);
  });

  it("requires resource obligations and lookups to reference this kernel", async () => {
    const configured = fakeResource("configured", "commit");
    const missing = fakeResource("missing", "commit");

    await expect(
      createTestKernel({
        bootstrap: () => bootstrapProductionApp("missing-obligation"),
        fidelity: "application",
        obligations: [{ kind: "after-commit", resource: missing }],
        resources: [configured],
      }),
    ).rejects.toBeInstanceOf(TestKernelResourceNotFoundProblem);

    const kernel = await createTestKernel({
      bootstrap: () => bootstrapProductionApp("missing-lookup"),
      fidelity: "application",
      resources: [configured],
    });
    expect(() => kernel.resource(missing)).toThrow(TestKernelResourceNotFoundProblem);
    await kernel.dispose();
  });

  it("creates isolated singleton instances from a generated graph installed before kernel boot", async () => {
    const bootstrap = () => {
      Container.installGeneratedGraph(DECORATED_KERNEL_GRAPH);
      return createApp({
        controllers: [DecoratedKernelController as never],
        diValidation: "enforce",
        middlewares: [productionSecurityMiddleware],
        securityValidation: "enforce",
      });
    };
    const [first, second] = await Promise.all([
      createTestKernel({ bootstrap, fidelity: "application" }),
      createTestKernel({ bootstrap, fidelity: "application" }),
    ]);

    const [firstResponse, secondResponse] = await Promise.all([
      first.http.get("/decorated-kernel/identity"),
      second.http.get("/decorated-kernel/identity"),
    ]);

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    expect(first.get(DecoratedKernelService)).not.toBe(second.get(DecoratedKernelService));

    await Promise.all([first.dispose(), second.dispose()]);
  });

  it.each(["node", "lambda"] as const)(
    "exercises the %s adapter lifecycle without opening a network port",
    async (adapter) => {
      const kernel = await createTestKernel({
        adapter,
        bootstrap: () => bootstrapProductionApp(adapter),
        fidelity: "adapter",
      });

      const response = await kernel.http.get("/kernel/value");

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ value: adapter });
      expect(kernel.fidelity.runtime).toBe(adapter);

      await kernel.dispose();
    },
  );

  describe.each(["node", "lambda"] as const)("%s request body fidelity", (adapter) => {
    it.each([
      {
        name: "binary",
        contentType: "application/octet-stream",
        body: new Uint8Array([255, 0, 254]),
        base64: true,
      },
      {
        name: "ASCII binary",
        contentType: "application/octet-stream",
        body: new Uint8Array([65, 0, 66]),
        base64: true,
      },
      { name: "JSON", contentType: "application/json", body: '{"value":"한글"}', base64: false },
      { name: "text", contentType: "text/plain; charset=utf-8", body: "hello 한글", base64: false },
      { name: "empty", contentType: "text/plain", body: "", base64: false },
      { name: "absent", contentType: "text/plain", body: undefined, base64: false },
      {
        name: "invalid UTF-8 text",
        contentType: "text/plain",
        body: new Uint8Array([255, 0, 254]),
        base64: true,
      },
      {
        name: "encoded text",
        contentType: "text/plain",
        body: new Uint8Array([31, 139, 0, 255]),
        contentEncoding: "gzip",
        base64: true,
      },
      {
        name: "UTF-8-compatible encoded text",
        contentType: "text/plain",
        body: new Uint8Array([65, 66]),
        contentEncoding: "br",
        base64: true,
      },
      {
        name: "UTF-8 BOM",
        contentType: "text/plain",
        body: new Uint8Array([239, 187, 191, 65]),
        base64: false,
      },
    ])(
      "preserves $name bytes and content headers",
      async ({ contentType, body, contentEncoding, base64 }) => {
        let event: LambdaEvent | undefined;
        const app = createApp({
          controllers: [BodyFidelityController],
          diValidation: "enforce",
          securityValidation: "enforce",
          middlewares: [
            productionSecurityMiddleware,
            async (ctx) => {
              return ctx.jsonResponse({
                bytes: [...new Uint8Array(await ctx.raw.req.raw.arrayBuffer())],
                contentType: ctx.header("content-type"),
                contentEncoding: ctx.header("content-encoding") ?? null,
              });
            },
          ],
        });
        const handler = app.lambdaHandler();
        vi.spyOn(app, "lambdaHandler").mockReturnValue(async (input, context) => {
          event = input;
          return handler(input, context);
        });
        const kernel = await createTestKernel({
          adapter,
          bootstrap: () => app,
          fidelity: "adapter",
        });
        try {
          const response = await kernel.request("/upload", {
            method: "POST",
            headers: {
              "content-type": contentType,
              ...(contentEncoding ? { "content-encoding": contentEncoding } : {}),
            },
            body,
          });
          const expected =
            typeof body === "string" ? [...new TextEncoder().encode(body)] : [...(body ?? [])];
          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toEqual({
            bytes: expected,
            contentType,
            contentEncoding: contentEncoding ?? null,
          });
          if (adapter === "lambda") {
            expect(event?.isBase64Encoded).toBe(base64);
            if (typeof body === "string") expect(event?.body).toBe(body);
          }
        } finally {
          await kernel.dispose();
        }
      },
    );
  });

  it("isolates providers, events, transactions, request state, and evidence across concurrent kernels", async () => {
    const [first, second] = await Promise.all([
      createTestKernel({
        bootstrap: async () => {
          await Promise.resolve();
          return bootstrapProductionApp("first");
        },
        fidelity: "application",
      }),
      createTestKernel({
        bootstrap: async () => {
          await Promise.resolve();
          return bootstrapProductionApp("second");
        },
        fidelity: "application",
      }),
    ]);

    const firstEvents = first.run(() => EventBusConfig.getInstance());
    const secondEvents = second.run(() => EventBusConfig.getInstance());
    first.run(() =>
      firstEvents.subscribe({
        eventName: "first",
        handlerClass: class First {
          handle(): void {}
        },
      }),
    );
    second.run(() =>
      secondEvents.subscribe({
        eventName: "second",
        handlerClass: class Second {
          handle(): void {}
        },
      }),
    );

    const [firstResponse, secondResponse] = await Promise.all([
      first.http.get("/kernel/value"),
      second.http.get("/kernel/value"),
    ]);
    const [firstBody, secondBody] = await Promise.all([
      firstResponse.json(),
      secondResponse.json(),
    ]);

    expect(first.get(KernelValueService).value).toBe("first");
    expect(second.get(KernelValueService).value).toBe("second");
    expect(firstEvents).not.toBe(secondEvents);
    expect([...firstEvents.getSubscriptions()].map((item) => item.eventName)).toEqual(["first"]);
    expect([...secondEvents.getSubscriptions()].map((item) => item.eventName)).toEqual(["second"]);
    expect(first.transactionContext).not.toBe(second.transactionContext);
    expect(firstBody).toMatchObject({ value: "first" });
    expect(secondBody).toMatchObject({ value: "second" });
    expect((firstBody as { requestId: string }).requestId).not.toBe(
      (secondBody as { requestId: string }).requestId,
    );
    expect(first.evidence).toHaveLength(1);
    expect(second.evidence).toHaveLength(1);

    await Promise.all([first.dispose(), second.dispose()]);
  });

  it("fails application bootstrap when a controller is not decorated", async () => {
    await expect(
      createTestKernel({
        bootstrap: () =>
          createApp({
            controllers: [UndecoratedKernelController],
            diValidation: "enforce",
            middlewares: [productionSecurityMiddleware],
            securityValidation: "enforce",
          }),
        fidelity: "application",
      }),
    ).rejects.toThrow("Provider UndecoratedKernelController is not registered");
  });

  it("fails application bootstrap for an invalid singleton-to-request scope", async () => {
    class RequestDependency {}
    class InvalidSingleton {
      constructor(readonly dependency: RequestDependency) {}
    }

    await expect(
      createTestKernel({
        bootstrap: () => {
          Controller("/invalid-scope")(InvalidSingleton);
          Container.installGeneratedGraph(
            defineGeneratedDiGraph({
              version: "croco.generated-di-graph.v1",
              graphId: "testing.invalid-scope",
              compilerVersion: "test",
              inputHash: "testing.invalid-scope.v1",
              providers: [
                {
                  token: RequestDependency,
                  tokenId: "testing:RequestDependency",
                  debugName: "RequestDependency",
                  scope: "request",
                  dependencies: [],
                  factory: () => new RequestDependency(),
                  sourceLocation: { file: "src/tests/TestKernel.spec.ts" },
                },
                {
                  token: InvalidSingleton,
                  tokenId: "testing:InvalidSingleton",
                  debugName: "InvalidSingleton",
                  scope: "singleton",
                  dependencies: [
                    {
                      token: RequestDependency,
                      tokenId: "testing:RequestDependency",
                      parameterIndex: 0,
                    },
                  ],
                  factory: (resolver) => new InvalidSingleton(resolver.get(RequestDependency)),
                  sourceLocation: { file: "src/tests/TestKernel.spec.ts" },
                },
              ],
              roots: [InvalidSingleton],
            }),
          );
          Container.set(KernelValueService, new KernelValueService("invalid-scope"));
          Container.set(KernelController, new KernelController());
          return createApp({
            controllers: [KernelController, InvalidSingleton as never],
            diValidation: "enforce",
            middlewares: [productionSecurityMiddleware],
            securityValidation: "enforce",
          });
        },
        fidelity: "application",
      }),
    ).rejects.toThrow("cannot depend on request-scoped");
  });

  it("fails application bootstrap when production security validation fails", async () => {
    await expect(
      createTestKernel({
        bootstrap: () => {
          Container.set(KernelValueService, new KernelValueService("security"));
          Container.set(KernelController, new KernelController());
          return createApp({
            controllers: [KernelController],
            diValidation: "enforce",
            middlewares: [],
            securityValidation: "enforce",
          });
        },
        fidelity: "application",
      }),
    ).rejects.toThrow("Missing required security middleware");
  });

  it("requires lower validation fidelity to be explicit", async () => {
    let cleanupCalls = 0;

    await expect(
      createTestKernel({
        bootstrap: () => ({
          app: createApp({
            controllers: [],
            diValidation: "off",
            securityValidation: "off",
          }),
          dispose: () => {
            cleanupCalls += 1;
          },
        }),
        fidelity: "application",
      }),
    ).rejects.toBeInstanceOf(TestKernelValidationProblem);
    expect(cleanupCalls).toBe(1);

    const kernel = await createTestKernel({
      bootstrap: () =>
        createApp({
          controllers: [],
          diValidation: "off",
          securityValidation: "off",
        }),
      fidelity: "application",
      validation: { di: "off", security: "off" },
    });
    expect(kernel.fidelity.validation).toBe("overridden");
    await kernel.dispose();
  });

  it("runs registered cleanup when bootstrap fails before returning an app", async () => {
    let cleanupCalls = 0;

    await expect(
      createTestKernel({
        bootstrap: ({ onCleanup }) => {
          onCleanup(() => {
            cleanupCalls += 1;
          });
          throw new Error("bootstrap failed");
        },
        fidelity: "application",
      }),
    ).rejects.toThrow("bootstrap failed");
    expect(cleanupCalls).toBe(1);
  });

  it("preserves structured resource cleanup evidence when bootstrap also fails", async () => {
    class ResourceCleanupProblem extends Problem {
      constructor() {
        super(
          "testing/test-kernel-resource-fidelity",
          ProblemCategory.InternalServerError,
          "Resource cleanup failed.",
          {
            extensions: {
              logs: ["container cleanup failed"],
              recovery: "stop the retained container",
              stage: "cleanup",
            },
          },
        );
      }
    }

    const cleanupFailure = new ResourceCleanupProblem();
    const resource: TestResource<FakeResourceConnection> = {
      id: "cleanup-evidence",
      async start() {
        return {
          connection: { identity: "cleanup-evidence" },
          diagnostics: [],
          dispose: () => {
            throw cleanupFailure;
          },
          fidelity: {
            id: "cleanup-evidence",
            image: "example.invalid/resource@sha256:abc",
            isolation: "database-per-worker",
            kind: "fake",
            mode: "commit",
          },
        };
      },
    };
    let thrown: unknown;
    try {
      await createTestKernel({
        bootstrap: () => {
          throw new Error("bootstrap failed");
        },
        fidelity: "application",
        resources: [resource],
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TestKernelDisposalProblem);
    expect(thrown).toMatchObject({
      cause: { message: "bootstrap failed" },
      extensions: {
        failureCount: 1,
        failures: [
          expect.objectContaining({
            code: "testing/test-kernel-resource-fidelity",
            logs: ["container cleanup failed"],
            recovery: "stop the retained container",
            stage: "cleanup",
          }),
        ],
      },
    });
  });

  it("runs cleanup exactly once and surfaces cleanup failures", async () => {
    let cleanupCalls = 0;
    let fallbackCleanupCalls = 0;
    const lifecycle: string[] = [];
    const resource = fakeResource("cleanup", "commit", lifecycle);
    const wrapper = {
      app: bootstrapProductionApp("cleanup"),
      failure: new Error("cleanup failed"),
      dispose() {
        cleanupCalls += 1;
        throw this.failure;
      },
    };
    const kernel = await createTestKernel({
      bootstrap: () => wrapper,
      dispose: () => {
        fallbackCleanupCalls += 1;
        throw new Error("application cleanup failed");
      },
      fidelity: "application",
      resources: [resource],
    });

    const firstDisposal = kernel.dispose();
    const secondDisposal = kernel.dispose();

    expect(firstDisposal).toBe(secondDisposal);
    await expect(firstDisposal).rejects.toThrow(TestKernelDisposalProblem);
    await expect(secondDisposal).rejects.toThrow(TestKernelDisposalProblem);
    expect(cleanupCalls).toBe(1);
    expect(fallbackCleanupCalls).toBe(1);
    await expect(firstDisposal).rejects.toMatchObject({
      extensions: {
        failureCount: 2,
        failures: [
          expect.objectContaining({ message: "cleanup failed" }),
          expect.objectContaining({ message: "application cleanup failed" }),
        ],
      },
    });
    expect(lifecycle).toEqual(["resource:cleanup:start", "resource:cleanup:dispose"]);
  });

  it("disposes through await using and rejects access after disposal starts", async () => {
    let kernelRef!: TestKernel;

    {
      await using kernel = await createTestKernel({
        bootstrap: () => bootstrapProductionApp("async-dispose"),
        fidelity: "application",
      });
      kernelRef = kernel;
      expect(kernel.get(KernelValueService).value).toBe("async-dispose");
    }

    expect(() => kernelRef.get(KernelValueService)).toThrow(TestKernelDisposedProblem);
    expect(() => kernelRef.http.get("/kernel/value")).toThrow(TestKernelDisposedProblem);
    expect(() => kernelRef.run(() => undefined)).toThrow(TestKernelDisposedProblem);
  });

  it("reports unresolved tracked work without hanging cleanup", async () => {
    let cleanupCalls = 0;
    const kernel = await createTestKernel({
      bootstrap: () => bootstrapProductionApp("in-flight"),
      dispose: () => {
        cleanupCalls += 1;
      },
      fidelity: "application",
    });

    kernel.waitUntil(new Promise<void>(() => undefined), "response.flush");

    await expect(kernel.dispose()).rejects.toThrow(TestKernelDisposalProblem);
    expect(cleanupCalls).toBe(1);
  });

  it("preserves rejected tracked work as leak evidence", async () => {
    const kernel = await createTestKernel({
      bootstrap: () => bootstrapProductionApp("tracked-rejection"),
      fidelity: "application",
    });

    kernel.waitUntil(Promise.reject(new Error("response flush failed")), "response.flush");
    await Promise.resolve();

    let error: unknown;
    try {
      kernel.expectClean();
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      extensions: {
        leaks: expect.arrayContaining([
          {
            category: "operation-failure",
            failure: { message: "response flush failed", name: "Error" },
            source: "response.flush",
          },
        ]),
      },
    });
    await expect(kernel.dispose()).rejects.toThrow(TestKernelDisposalProblem);
  });

  it("isolates and executes production shutdown hooks for each kernel", async () => {
    let firstShutdowns = 0;
    let secondShutdowns = 0;
    const [first, second] = await Promise.all([
      createTestKernel({
        bootstrap: () => {
          ShutdownManager.getInstance().register({
            onShutdown: async () => {
              firstShutdowns += 1;
            },
          });
          return bootstrapProductionApp("first-shutdown");
        },
        fidelity: "application",
      }),
      createTestKernel({
        bootstrap: () => {
          ShutdownManager.getInstance().register({
            onShutdown: async () => {
              secondShutdowns += 1;
            },
          });
          return bootstrapProductionApp("second-shutdown");
        },
        fidelity: "application",
      }),
    ]);

    await first.dispose();
    expect(firstShutdowns).toBe(1);
    expect(secondShutdowns).toBe(0);

    await second.dispose();
    expect(firstShutdowns).toBe(1);
    expect(secondShutdowns).toBe(1);
  });

  it("surfaces production shutdown hook failures through disposal", async () => {
    const kernel = await createTestKernel({
      bootstrap: () => {
        ShutdownManager.getInstance().register({
          onShutdown: () => {
            throw new Error("shutdown failed");
          },
        });
        return bootstrapProductionApp("shutdown-failure");
      },
      fidelity: "application",
    });

    await expect(kernel.dispose()).rejects.toThrow(TestKernelDisposalProblem);
  });

  it("injects deterministic runtime controls and reports replay metadata", async () => {
    let bootstrapReplay:
      | {
          readonly scenarioId: string;
          readonly seed: string;
          readonly virtualTime: string;
        }
      | undefined;
    const kernel = await createTestKernel({
      bootstrap: async (context) => {
        await context.clock.advanceBy("1m");
        bootstrapReplay = context.replay;
        expect(context.environment.get("CROCO_TEST_KERNEL_SCOPE")).toBe("first");
        expect(context.ids.next("bootstrap")).toContain("retry-scenario");
        return bootstrapProductionApp("controls");
      },
      clock: "2026-02-03T04:05:06.000Z",
      environment: { CROCO_TEST_KERNEL_SCOPE: "first" },
      fidelity: "application",
      ids: "retry-scenario",
      scenarioId: "retry-timeout",
    });

    expect(kernel.replay).toBeDefined();
    expect(bootstrapReplay).toBeDefined();
    expect(bootstrapReplay).toEqual({
      scenarioId: "retry-timeout",
      seed: "retry-scenario",
      virtualTime: "2026-02-03T04:06:06.000Z",
    });
    expect(kernel.replay).toEqual(bootstrapReplay);
    expect(process.env["CROCO_TEST_KERNEL_SCOPE"]).not.toBe("first");

    await kernel.dispose();
  });

  it("clones caller-provided controls so concurrent kernels do not share time or ID state", async () => {
    const sharedClock = fixedClock("2026-01-01T00:00:00.000Z");
    const sharedIds = seededIds("concurrent-kernels");
    sharedIds.next("already-used");
    const expectedIds = sharedIds.fork();
    expectedIds.next("scenario");
    expectedIds.next("test");
    const [first, second] = await Promise.all(
      ["first", "second"].map((value) =>
        createTestKernel({
          bootstrap: () => bootstrapProductionApp(value),
          clock: sharedClock,
          fidelity: "application",
          ids: sharedIds,
        }),
      ),
    );

    await first.clock.advanceBy("30s");
    const firstExtraId = first.ids.next("extra");
    const expectedExtraId = expectedIds.next("extra");

    expect(first.clock.now.toISOString()).toBe("2026-01-01T00:00:30.000Z");
    expect(second.clock.now.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(firstExtraId).toBe(expectedExtraId);
    expect(second.ids.next("extra")).toBe(firstExtraId);

    await Promise.all([first.dispose(), second.dispose()]);
  });

  it("reports pending scheduled work and after-commit hooks with stable leak evidence", async () => {
    const kernel = await createTestKernel({
      bootstrap: () => bootstrapProductionApp("leaks"),
      fidelity: "application",
      transactionContext: createTestingTransactionContext({ inTransaction: true }),
    });

    kernel.clock.schedule(() => undefined, "30s", "retry:payment");
    await kernel.transactionContext.runInTransaction(() => {
      kernel.transactionContext.onAfterCommit(() => undefined);
    });

    expect(() => kernel.expectClean()).toThrow(TestKernelLeakProblem);
    try {
      kernel.expectClean();
    } catch (error) {
      expect(error).toMatchObject({
        code: "testing/test-kernel-leak",
        extensions: {
          leaks: expect.arrayContaining([
            { category: "scheduled-work", source: "retry:payment" },
            { category: "after-commit", source: "transaction-context" },
          ]),
        },
      });
    }

    await kernel.clock.advanceBy("30s");
    let advancedLeak: unknown;
    try {
      kernel.expectClean();
    } catch (error) {
      advancedLeak = error;
    }
    expect(advancedLeak).toMatchObject({
      extensions: {
        replay: {
          scenarioId: expect.any(String),
          seed: expect.any(String),
          virtualTime: "2026-01-01T00:00:30.000Z",
        },
      },
    });
    await kernel.transactionContext.flushAfterCommitHooks();
    kernel.expectClean();
    await kernel.dispose();
  });

  it("reports running clock work until the callback completes", async () => {
    const kernel = await createTestKernel({
      bootstrap: () => bootstrapProductionApp("running-clock-work"),
      fidelity: "application",
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const callback = vi.fn(() => gate);
    kernel.clock.schedule(callback, 0, "scheduler:ongoing-job");

    try {
      await kernel.clock.advanceBy(0);
      expect(callback).toHaveBeenCalledOnce();

      expect(() => kernel.expectClean()).toThrow(
        expect.objectContaining({
          code: "testing/test-kernel-leak",
          extensions: expect.objectContaining({
            leaks: [{ category: "scheduled-work", source: "scheduler:ongoing-job" }],
          }),
        }),
      );
    } finally {
      release();
      await kernel.clock.drain();
      await kernel.dispose();
    }

    expect(() => kernel.expectClean()).not.toThrow();
  });

  it("rejects disposal while a clock callback is still running", async () => {
    const kernel = await createTestKernel({
      bootstrap: () => bootstrapProductionApp("dispose-running-clock-work"),
      fidelity: "application",
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const callback = vi.fn(() => gate);
    kernel.clock.schedule(callback, 0, "scheduler:cleanup-job");

    try {
      await kernel.clock.advanceBy(0);
      expect(callback).toHaveBeenCalledOnce();

      await expect(kernel.dispose()).rejects.toMatchObject({
        code: "testing/test-kernel-disposal-failed",
        extensions: {
          failureCount: 1,
          failures: [
            {
              code: "testing/test-kernel-leak",
              leaks: [{ category: "scheduled-work", source: "scheduler:cleanup-job" }],
            },
          ],
        },
      });
    } finally {
      release();
      await kernel.clock.drain();
    }
  });

  it("reports tracked adapter work by its runtime boundary", async () => {
    const kernel = await createTestKernel({
      bootstrap: () => bootstrapProductionApp("tracked-boundaries"),
      fidelity: "application",
    });

    kernel.trackEventHandler(new Promise<void>(() => undefined), "events:payment.created");
    kernel.trackSpan(new Promise<void>(() => undefined), "telemetry:payment.create");
    kernel.trackResource(new Promise<void>(() => undefined), "postgres:connection");

    let error: unknown;
    try {
      kernel.expectClean();
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      extensions: {
        leaks: expect.arrayContaining([
          { category: "event-handler", source: "events:payment.created" },
          { category: "span", source: "telemetry:payment.create" },
          { category: "resource", source: "postgres:connection" },
        ]),
      },
    });
    await expect(kernel.dispose()).rejects.toThrow(TestKernelDisposalProblem);
  });
});
