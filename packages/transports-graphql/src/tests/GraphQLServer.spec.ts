import "reflect-metadata";
import { getEventListeners, once } from "node:events";
import {
  Agent,
  createServer,
  IncomingMessage,
  request as httpRequest,
  ServerResponse,
  Server,
} from "node:http";
import { connect } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Container, Context } from "@croco/framework-context";
import { Logger } from "@croco/framework-logger";
import { Problem, ProblemCategory } from "@croco/problems-core";
import {
  Field,
  FieldResolver,
  GRAPHQL_AUTH_GUARD_OPTIONS,
  GraphQLAuthGuard,
  Mutation,
  Ctx,
  ObjectType,
  Query,
  Resolver,
  Roles,
  Subscription,
  UseGuards,
  UseInterceptors,
} from "@croco/protocols-graphql";
import type {
  GraphQLGuard,
  GraphQLInterceptor,
  GraphQLInterceptorContext,
} from "@croco/protocols-graphql";
import { buildSchema, GraphQLError } from "graphql";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GraphQLServer } from "../libs/GraphQLServer";
import { SchemaCompiler } from "../libs/SchemaCompiler";
import {
  GraphQLBodyLimitConfigurationProblem,
  GraphQLRequestTimeoutConfigurationProblem,
  GraphQLResolversNotConfiguredProblem,
  GraphQLSchemaNotConfiguredProblem,
  GraphQLServerNotInitializedProblem,
} from "../libs/problems/GraphQLTransportProblems";

@ObjectType()
class User {
  @Field(() => String)
  id!: string;

  @Field(() => String)
  name!: string;

  @Field(() => String)
  email!: string;
}

@Resolver(() => User)
class UserResolver {
  private readonly userList = [
    { id: "1", name: "Alice", email: "alice@example.com" },
    { id: "2", name: "Bob", email: "bob@example.com" },
  ];

  @Query(() => [User])
  async getUsers(): Promise<User[]> {
    return this.userList;
  }

  @Query(() => String)
  async hello(): Promise<string> {
    return "Hello, GraphQL!";
  }
}

class RequestLedger {
  readonly id = Math.random().toString(36).slice(2);
}

@Resolver()
class RequestContextResolver {
  @Query(() => String, { nullable: true })
  requestId(): string | null {
    return Context.getRequestId();
  }

  @Query(() => String, { nullable: true })
  tenantId(): string | null {
    return Context.getTenantId();
  }

  @Query(() => String, { nullable: true })
  userId(): string | null {
    return Context.getCurrentUser()?.id ?? null;
  }

  @Query(() => String)
  ledgerId(): string {
    return Container.get(RequestLedger).id;
  }
}

function graphqlRequest(): Request {
  return new Request("http://localhost/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "{ requestId tenantId userId ledgerId }" }),
  });
}

async function readRequestContextData(response: Response): Promise<Record<string, string | null>> {
  const body = (await response.json()) as {
    data?: Record<string, string | null>;
    errors?: unknown;
  };
  if (!body.data) throw new Error(`GraphQL errors: ${JSON.stringify(body.errors)}`);
  return body.data;
}

class TestGraphQLProblem extends Problem {
  constructor(
    code: string,
    category: ProblemCategory,
    detail: string,
    extensions?: Record<string, unknown>,
  ) {
    super(code, category, detail, { extensions });
  }
}

@Resolver()
class ProblemResolver {
  @Query(() => String)
  publicProblem(): string {
    throw new TestGraphQLProblem(
      "GRAPHQL_INPUT_INVALID",
      ProblemCategory.ValidationError,
      "Email is invalid",
      {
        field: "email",
        requestId: "request-secret",
        traceId: "trace-secret",
        diagnostics: "provider-secret",
      },
    );
  }

  @Query(() => String)
  safeMessageProblem(): string {
    throw new TestGraphQLProblem(
      "ACCESS_DENIED",
      ProblemCategory.Forbidden,
      "You cannot access this tenant",
      {
        reason: "tenant mismatch",
        providerSecret: "secret",
      },
    );
  }

  @Query(() => String)
  operatorOnlyProblem(): string {
    throw new TestGraphQLProblem(
      "transports-graphql/schema-not-configured",
      ProblemCategory.InternalServerError,
      "Database password is invalid",
      {
        reason: "database password is invalid",
      },
    );
  }

  @Query(() => String)
  unknownProblem(): string {
    throw new TestGraphQLProblem(
      "example/user-not-found",
      ProblemCategory.NotFound,
      "User 123 was not found",
      {
        reason: "deleted",
        diagnostics: "store:primary",
      },
    );
  }

  @Query(() => String)
  wrappedProblem(): string {
    throw new GraphQLError("Wrapped provider secret", {
      originalError: new TestGraphQLProblem(
        "GRAPHQL_INPUT_INVALID",
        ProblemCategory.ValidationError,
        "Wrapped email is invalid",
        {
          field: "email",
          diagnostics: "provider-secret",
        },
      ),
    });
  }

  @Query(() => String)
  unhandledProblem(): string {
    throw Object.assign(new Error("Unhandled provider secret"), {
      code: "ACCESS_DENIED",
      category: ProblemCategory.Forbidden,
    });
  }
}

const policyEvents: string[] = [];

class HeaderGuard implements GraphQLGuard {
  constructor(private readonly requiredAuthorization: string) {}

  canActivate(context: GraphQLInterceptorContext): boolean {
    policyEvents.push("guard");
    const headers = context.context.headers as Record<string, string> | undefined;
    return headers?.authorization === this.requiredAuthorization;
  }
}

class FirstPolicyInterceptor implements GraphQLInterceptor {
  async intercept(
    _context: GraphQLInterceptorContext,
    next: { handle(): Promise<unknown> },
  ): Promise<unknown> {
    policyEvents.push("first:before");
    const result = await next.handle();
    policyEvents.push("first:after");
    return result;
  }
}

class SecondPolicyInterceptor implements GraphQLInterceptor {
  async intercept(
    _context: GraphQLInterceptorContext,
    next: { handle(): Promise<unknown> },
  ): Promise<unknown> {
    policyEvents.push("second:before");
    const result = await next.handle();
    policyEvents.push("second:after");
    return result;
  }
}

@Resolver()
class PolicyResolver {
  @Query(() => String)
  @Roles("admin")
  @UseGuards(HeaderGuard)
  @UseInterceptors(FirstPolicyInterceptor, SecondPolicyInterceptor)
  protectedValue(): string {
    policyEvents.push("resolver");
    return "authorized";
  }
}

@ObjectType()
class PolicyPerson {
  @Field(() => String)
  id!: string;
}

@ObjectType()
class PolicyOrganization {
  @Field(() => String)
  id!: string;
}

class AllowFieldGuard implements GraphQLGuard {
  canActivate(): boolean {
    return true;
  }
}

class DenyFieldGuard implements GraphQLGuard {
  canActivate(): boolean {
    return false;
  }
}

class AllowSubscriptionGuard implements GraphQLGuard {
  canActivate(): boolean {
    return true;
  }
}

@Resolver()
class PolicyFieldQueryResolver {
  @Query(() => PolicyPerson)
  person(): PolicyPerson {
    return { id: "person" };
  }

  @Query(() => PolicyOrganization, { nullable: true })
  organization(): PolicyOrganization {
    return { id: "organization" };
  }
}

@Resolver(() => PolicyPerson)
class PolicyPersonFieldResolver {
  @FieldResolver(() => String)
  @UseGuards(AllowFieldGuard)
  id(): string {
    return "person";
  }
}

@Resolver(() => PolicyOrganization)
class PolicyOrganizationFieldResolver {
  @FieldResolver(() => String)
  @UseGuards(DenyFieldGuard)
  id(): string {
    return "organization";
  }
}

@Resolver()
class PolicySubscriptionResolver {
  @Query(() => String)
  policyHealth(): string {
    return "ok";
  }

  @Subscription(() => String, { topics: "policy-update" })
  @UseGuards(AllowSubscriptionGuard)
  @Roles("admin")
  policyUpdate(): string {
    return "authorized";
  }
}

type LoggerMock = Logger & {
  child: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};

function createLoggerMock(): LoggerMock {
  const logger = {
    child: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  } as unknown as LoggerMock;
  logger.child.mockReturnValue(logger);
  return logger;
}

describe("GraphQLServer start", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    Container.reset();
  });

  it("should reject an occupied port with the original bind error", async () => {
    const occupied = createServer();
    occupied.listen(0);
    await once(occupied, "listening");
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });

    const listen = vi.spyOn(Server.prototype, "listen");
    try {
      await expect(server.start(address.port)).rejects.toMatchObject({
        code: "EADDRINUSE",
        syscall: "listen",
        port: address.port,
      });
      const nodeServer = listen.mock.contexts[0] as Server;
      expect(Reflect.get(server, "server")).toBeNull();
      expect(nodeServer.listening).toBe(false);
      expect(nodeServer.listenerCount("error")).toBe(0);
      expect(nodeServer.listeners("listening")).toEqual(createServer().listeners("listening"));
    } finally {
      await new Promise<void>((resolve, reject) => {
        occupied.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }, 2000);

  it("should remove startup listeners after successful binding", async () => {
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });
    await server.start(0);
    try {
      const nodeServer = Reflect.get(server, "server") as Server;
      expect(nodeServer.listening).toBe(true);
      expect(nodeServer.listenerCount("error")).toBe(0);
      expect(nodeServer.listeners("listening")).toEqual(createServer().listeners("listening"));
    } finally {
      await server.stop();
    }
  });

  it("should reject synchronous listen errors and remove startup listeners", async () => {
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });
    const listen = vi.spyOn(Server.prototype, "listen");
    await expect(server.start(-1)).rejects.toMatchObject({ code: "ERR_SOCKET_BAD_PORT" });
    const nodeServer = listen.mock.contexts[0] as Server;
    expect(Reflect.get(server, "server")).toBeNull();
    expect(nodeServer.listenerCount("error")).toBe(0);
    expect(nodeServer.listeners("listening")).toEqual(createServer().listeners("listening"));
  });

  it("should serve requests when optional startup logging throws", async () => {
    const logger = createLoggerMock();
    const log = vi.spyOn(logger, "info").mockImplementation(() => {
      throw new Error("startup logger failed");
    });
    Container.set(Logger, logger);
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });

    try {
      await server.start(0);
      const nodeServer = Reflect.get(server, "server") as Server;
      const address = nodeServer.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const response = await fetch(`http://localhost:${address.port}/graphql`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ hello }" }),
      });

      expect(log).toHaveBeenCalledOnce();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: { hello: "Hello, GraphQL!" } });
    } finally {
      await server.stop();
    }
  });
});

describe("GraphQLServer listener CORS", () => {
  const crossOrigin = "https://other.example.com";

  beforeEach(() => Container.reset());

  function sendListenerRequest(
    server: GraphQLServer,
    method: string,
    headers: Record<string, string>,
  ): Promise<{ readonly status: number; readonly headers: Record<string, unknown> }> {
    const address = (Reflect.get(server, "server") as Server).address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        { host: "127.0.0.1", port: address.port, path: "/graphql", method, headers },
        (response) => {
          response.resume();
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, headers: response.headers }),
          );
        },
      );
      request.on("error", reject);
      request.end(method === "POST" ? JSON.stringify({ query: "{ hello }" }) : undefined);
    });
  }

  function corsHeaders(headers: Record<string, unknown>) {
    return Object.fromEntries(
      Object.entries(headers).filter(
        ([name]) => name.startsWith("access-control-") || name === "vary",
      ),
    );
  }

  async function withListener(
    cors: boolean | undefined,
    run: (server: GraphQLServer) => Promise<void>,
  ): Promise<void> {
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
      cors,
    });
    await server.start(0);
    try {
      await run(server);
    } finally {
      await server.stop();
    }
  }

  const preflightHeaders = {
    origin: crossOrigin,
    "access-control-request-method": "POST",
    "access-control-request-headers": "content-type",
  };

  it("does not grant cross-origin access when cors is not configured", async () => {
    await withListener(undefined, async (server) => {
      const preflight = await sendListenerRequest(server, "OPTIONS", preflightHeaders);
      const query = await sendListenerRequest(server, "POST", {
        origin: crossOrigin,
        "content-type": "application/json",
      });

      expect(preflight.status).toBe(405);
      expect(corsHeaders(preflight.headers)).toEqual({});
      expect(query.status).toBe(200);
      expect(corsHeaders(query.headers)).toEqual({});
    });
  });

  it("serves Origin-less queries and same-origin GraphiQL when cors is not configured", async () => {
    await withListener(undefined, async (server) => {
      const query = await sendListenerRequest(server, "POST", {
        "content-type": "application/json",
      });
      const graphiql = await sendListenerRequest(server, "GET", { accept: "text/html" });

      expect(query.status).toBe(200);
      expect(graphiql.status).toBe(200);
      expect(graphiql.headers["content-type"]).toContain("text/html");
    });
  });

  it("keeps reflecting any origin with credentials when cors is true", async () => {
    await withListener(true, async (server) => {
      const preflight = await sendListenerRequest(server, "OPTIONS", preflightHeaders);
      const query = await sendListenerRequest(server, "POST", {
        origin: crossOrigin,
        "content-type": "application/json",
      });

      expect(preflight.status).toBe(204);
      expect(corsHeaders(preflight.headers)).toEqual({
        "access-control-allow-origin": crossOrigin,
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "content-type",
        "access-control-allow-credentials": "true",
        vary: "Origin, Access-Control-Request-Headers",
      });
      expect(corsHeaders(query.headers)).toEqual({
        "access-control-allow-origin": crossOrigin,
        "access-control-allow-credentials": "true",
        vary: "Origin",
      });
    });
  });
});

describe("GraphQLServer listener lifecycle", () => {
  let listeners: Server[];
  let lifecycleEvents: string[];

  beforeEach(() => {
    Container.reset();
    listeners = [];
    lifecycleEvents = [];
    const listen = Server.prototype.listen;
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (
      this: Server,
      ...args: Parameters<Server["listen"]>
    ) {
      listeners.push(this);
      lifecycleEvents.push("listen");
      return Reflect.apply(listen, this, args) as Server;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      listeners
        .filter((listener) => listener.listening)
        .map(
          (listener) =>
            new Promise<void>((resolve, reject) => {
              listener.close((error) => (error ? reject(error) : resolve()));
              listener.closeAllConnections();
            }),
        ),
    );
  });

  function createGraphQLServer(): GraphQLServer {
    return new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });
  }

  it("should retain the first listener on repeated start and close it on stop", async () => {
    const server = createGraphQLServer();
    await server.start(0);
    const firstAddress = listeners[0].address();
    await server.start(0);
    expect(listeners).toHaveLength(1);
    expect(listeners[0].address()).toEqual(firstAddress);
    await server.stop();
    expect(listeners.every((listener) => !listener.listening)).toBe(true);
  });

  it("should join concurrent starts without creating another listener", async () => {
    const server = createGraphQLServer();
    await Promise.all([server.start(0), server.start(-1), server.start(0)]);
    expect(listeners).toHaveLength(1);
    expect(listeners[0].listening).toBe(true);
    await server.stop();
    expect(listeners.every((listener) => !listener.listening)).toBe(true);
  });

  it.each(["initialize", "start"] as const)(
    "should compile the schema and initialize Yoga once when initialize overlaps %s",
    async (entrypoint) => {
      const compileSchema = vi.spyOn(SchemaCompiler, "compileSchema");
      const onYogaInit = vi.fn();
      const server = new GraphQLServer({
        schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
        plugins: [{ onYogaInit }],
      });

      const first = server.initialize();
      const second = entrypoint === "start" ? server.start(0) : server.initialize();
      await Promise.all([first, second]);
      await server.initialize();

      expect(compileSchema).toHaveBeenCalledTimes(1);
      expect(onYogaInit).toHaveBeenCalledTimes(1);
      if (entrypoint === "start") {
        const address = listeners[0]?.address();
        if (!address || typeof address === "string") throw new Error("Expected TCP address");
        const response = await fetch(`http://localhost:${address.port}/graphql?query=%7Bhello%7D`);
        expect(await response.json()).toEqual({ data: { hello: "Hello, GraphQL!" } });
      } else {
        const { data } = await executeQuery(server, "{ hello }");
        expect(data).toEqual({ data: { hello: "Hello, GraphQL!" } });
      }
    },
  );

  it("should share a compilation failure with initialize and start and then retry", async () => {
    const failure = new GraphQLResolversNotConfiguredProblem();
    const compile = SchemaCompiler.compileSchema;
    const compileSchema = vi.spyOn(SchemaCompiler, "compileSchema").mockRejectedValue(failure);
    const onYogaInit = vi.fn();
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
      plugins: [{ onYogaInit }],
    });

    await Promise.all([
      expect(server.initialize()).rejects.toBe(failure),
      expect(server.initialize()).rejects.toBe(failure),
      expect(server.start(0)).rejects.toBe(failure),
    ]);
    expect(compileSchema).toHaveBeenCalledTimes(1);
    expect(onYogaInit).not.toHaveBeenCalled();
    expect(listeners).toHaveLength(0);

    compileSchema.mockImplementation(compile);
    await server.start(0);
    await server.initialize();
    expect(compileSchema).toHaveBeenCalledTimes(2);
    expect(onYogaInit).toHaveBeenCalledTimes(1);
    expect(listeners[0].listening).toBe(true);
  });

  it("should let a start admitted during initialization failure observe that failure", async () => {
    let signalCompilationStarted: (() => void) | undefined;
    const compilationStarted = new Promise<void>((resolve) => {
      signalCompilationStarted = resolve;
    });
    let rejectCompilation: ((error: unknown) => void) | undefined;
    const compileSchema = vi.spyOn(SchemaCompiler, "compileSchema").mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectCompilation = reject;
          signalCompilationStarted?.();
        }),
    );
    const server = createGraphQLServer();
    const failure = new GraphQLResolversNotConfiguredProblem();
    let initializationRejected = false;
    const initialization = server.initialize().catch((error: unknown) => {
      initializationRejected = true;
      return error;
    });

    await compilationStarted;
    rejectCompilation?.(failure);
    // Admit start after compilation rejects, while the public initialization is still settling.
    await Promise.resolve();
    await Promise.resolve();
    expect(initializationRejected).toBe(false);
    await expect(server.start(0)).rejects.toBe(failure);
    await expect(initialization).resolves.toBe(failure);
    expect(compileSchema).toHaveBeenCalledTimes(1);
    expect(listeners).toHaveLength(0);

    await server.start(0);
    expect(compileSchema).toHaveBeenCalledTimes(2);
    expect(listeners[0].listening).toBe(true);
  });

  it.each(["initialize", "start", "stop"] as const)(
    "should coordinate %s reentered from a Yoga initialization hook",
    async (operation) => {
      let nested: Promise<void> | undefined;
      const onYogaInit = vi.fn(() => {
        if (onYogaInit.mock.calls.length > 1) return;
        nested = operation === "start" ? server.start(0) : server[operation]();
      });
      const server = new GraphQLServer({
        schema: buildSchema("type Query { sample: String }"),
        plugins: [{ onYogaInit }],
      });
      await server.start(0);
      expect(onYogaInit).toHaveBeenCalledTimes(1);
      await nested;
      expect(listeners).toHaveLength(1);
      expect(listeners[0].listening).toBe(operation !== "stop");
      await server.stop();
      expect(listeners[0].listening).toBe(false);
    },
  );

  it("should wait for an in-flight start before completing stop", async () => {
    const server = createGraphQLServer();
    const starting = server.start(0);
    const stopping = server.stop();
    await Promise.all([starting, stopping]);
    expect(listeners).toHaveLength(1);
    expect(listeners[0].listening).toBe(false);
    await server.start(0);
    expect(listeners).toHaveLength(2);
    expect(listeners[1].listening).toBe(true);
    await server.stop();
  });

  it("should restart only after a pending stop completes", async () => {
    const server = createGraphQLServer();
    await server.start(0);
    listeners[0].once("close", () => lifecycleEvents.push("close"));
    const stopping = server.stop();
    const restarting = server.start(0);
    await Promise.all([stopping, restarting]);
    expect(lifecycleEvents).toEqual(["listen", "close", "listen"]);
    expect(listeners).toHaveLength(2);
    expect(listeners[0].listening).toBe(false);
    expect(listeners[1].listening).toBe(true);
    await server.stop();
    expect(listeners.every((listener) => !listener.listening)).toBe(true);
  });

  it("should retry after a synchronous start failure", async () => {
    const server = createGraphQLServer();
    await expect(server.start(-1)).rejects.toMatchObject({ code: "ERR_SOCKET_BAD_PORT" });
    await expect(server.stop()).resolves.toBeUndefined();
    await server.start(0);
    expect(listeners[0].listening).toBe(false);
    expect(listeners[1].listening).toBe(true);
    await server.stop();
  });

  it("should share a bind failure then retry after the port becomes available", async () => {
    const occupied = createServer();
    occupied.listen(0);
    await once(occupied, "listening");
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const server = createGraphQLServer();
    const starting = server.start(address.port);
    const joining = server.start(0);
    const stopping = server.stop();
    const outcomes = await Promise.allSettled([starting, joining]);
    expect(outcomes[0]).toMatchObject({ status: "rejected", reason: { code: "EADDRINUSE" } });
    expect(outcomes[1]).toEqual(outcomes[0]);
    await expect(stopping).resolves.toBeUndefined();
    await new Promise<void>((resolve, reject) =>
      occupied.close((error) => (error ? reject(error) : resolve())),
    );
    await server.start(address.port);
    expect(listeners.at(-1)?.address()).toMatchObject({ port: address.port });
    await server.stop();
    expect(listeners.every((listener) => !listener.listening)).toBe(true);
  });
});

describe("GraphQLServer stop", () => {
  beforeEach(() => {
    Container.reset();
  });

  it("should resolve when stopped before starting", async () => {
    await expect(new GraphQLServer().stop()).resolves.toBeUndefined();
  });

  it("should close the Node listener and await Yoga disposal once per start", async () => {
    let signalDisposal: (() => void) | undefined;
    const disposalStarted = new Promise<void>((resolve) => {
      signalDisposal = resolve;
    });
    let finishDisposal: (() => void) | undefined;
    const cleanup = new Promise<void>((resolve) => {
      finishDisposal = resolve;
    });
    const onYogaInit = vi.fn();
    const onDispose = vi.fn(() => {
      signalDisposal?.();
      return cleanup;
    });
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
      plugins: [{ onYogaInit, onDispose }],
    });

    await server.start(0);
    try {
      const listener = Reflect.get(server, "server") as Server;
      const onClose = vi.fn();
      listener.once("close", onClose);
      const response = await fetch(
        `http://localhost:${listeningPort(server)}/graphql?query=%7Bhello%7D`,
      );
      expect(await response.json()).toEqual({ data: { hello: "Hello, GraphQL!" } });
      const stopping = Promise.all([server.stop(), server.stop()]);
      try {
        expect(
          await withinShutdownDeadline(
            Promise.race([disposalStarted.then(() => "disposing"), stopping.then(() => "stopped")]),
          ),
        ).toBe("disposing");
        expect(await Promise.race([stopping.then(() => "stopped"), nextTurn("pending")])).toBe(
          "pending",
        );
        expect(listener.listening).toBe(false);
        expect(onClose).toHaveBeenCalledOnce();
        expect(onDispose).toHaveBeenCalledTimes(1);
      } finally {
        finishDisposal?.();
        await withinShutdownDeadline(stopping);
      }

      await server.stop();
      expect(onDispose).toHaveBeenCalledTimes(1);
      expect(onYogaInit).toHaveBeenCalledTimes(1);
      await server.start(0);
      expect(onYogaInit).toHaveBeenCalledTimes(2);
      await server.stop();
      expect(onDispose).toHaveBeenCalledTimes(2);
    } finally {
      await withinShutdownDeadline(server.stop());
    }
  });

  it("should dispose Yoga after initialize without opening a listener", async () => {
    const onDispose = vi.fn();
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
      plugins: [{ onDispose }],
    });
    await server.initialize();
    const handler = server.getHandler();
    expect((await executeQuery(server, "{ hello }")).data).toEqual({
      data: { hello: "Hello, GraphQL!" },
    });

    await server.stop();
    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(() => server.getHandler()).toThrow(GraphQLServerNotInitializedProblem);

    await server.initialize();
    await expect(
      handler(new Request("http://localhost/graphql?query=%7Bhello%7D")),
    ).rejects.toBeInstanceOf(GraphQLServerNotInitializedProblem);
    expect((await executeQuery(server, "{ hello }")).data).toEqual({
      data: { hello: "Hello, GraphQL!" },
    });
    await server.stop();
    expect(onDispose).toHaveBeenCalledTimes(2);
  });

  it("should dispose Yoga when stop overlaps standalone initialization", async () => {
    const onDispose = vi.fn();
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
      plugins: [{ onDispose }],
    });

    await Promise.all([server.initialize(), server.stop()]);
    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(() => server.getHandler()).toThrow(GraphQLServerNotInitializedProblem);
  });

  it("should report Yoga disposal failure after closing the listener", async () => {
    const failure = new Error("plugin cleanup failed");
    const onDispose = vi.fn().mockRejectedValueOnce(failure);
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
      plugins: [{ onDispose }],
    });

    await server.start(0);
    const listener = Reflect.get(server, "server") as Server;
    try {
      const results = await withinShutdownDeadline(
        Promise.allSettled([server.stop(), server.stop()]),
      );
      expect(results[0]).toMatchObject({
        status: "rejected",
        reason: { code: "transports-graphql/yoga-disposal-failed", cause: failure },
      });
      expect(results[1]).toEqual(results[0]);
      expect(listener.listening).toBe(false);
      await expect(server.stop()).resolves.toBeUndefined();
      expect(onDispose).toHaveBeenCalledTimes(1);
      await server.start(0);
    } finally {
      await withinShutdownDeadline(server.stop());
    }
    expect(onDispose).toHaveBeenCalledTimes(2);
  });

  it("should resolve when stopped again after shutdown", async () => {
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });
    await server.start(0);
    try {
      await withinShutdownDeadline(server.stop());
      await expect(withinShutdownDeadline(server.stop())).resolves.toBeUndefined();
    } finally {
      await withinShutdownDeadline(server.stop());
    }
  });

  it("should close a retained idle keep-alive connection promptly", async () => {
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });
    const agent = new Agent({ keepAlive: true });
    await server.start(0);
    const nodeServer = Reflect.get(server, "server") as Server;
    const address = nodeServer.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");

    try {
      const freeSocket = once(agent, "free");
      const request = httpRequest({
        host: "localhost",
        port: address.port,
        path: "/graphql",
        agent,
      });
      request.on("response", (response) => response.resume());
      const response = once(request, "response");
      request.end();
      await withinShutdownDeadline(response);
      const [socket] = await withinShutdownDeadline(freeSocket);
      expect(socket.destroyed).toBe(false);
      expect(Object.values(agent.freeSockets).flat()).toContain(socket);
      const socketClosed = once(socket, "close");

      await withinShutdownDeadline(server.stop());
      await withinShutdownDeadline(socketClosed);
      expect(nodeServer.listening).toBe(false);
    } finally {
      agent.destroy();
      nodeServer.closeAllConnections();
      await withinShutdownDeadline(server.stop());
    }
  });

  it("should close an active incomplete HTTP request promptly", async () => {
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });
    await server.start(0);
    const nodeServer = Reflect.get(server, "server") as Server;
    const address = nodeServer.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    const socket = connect({ host: "localhost", port: address.port });
    socket.on("error", () => undefined);

    try {
      await withinShutdownDeadline(once(socket, "connect"));
      const requestReceived = once(nodeServer, "request");
      socket.write(
        "POST /graphql HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: keep-alive\r\n\r\n{",
      );
      const [request] = await withinShutdownDeadline(requestReceived);
      expect(request.complete).toBe(false);
      expect(socket.destroyed).toBe(false);
      const socketClosed = once(socket, "close");

      await withinShutdownDeadline(server.stop());
      await withinShutdownDeadline(socketClosed);
      expect(nodeServer.listening).toBe(false);
    } finally {
      socket.destroy();
      nodeServer.closeAllConnections();
      await withinShutdownDeadline(server.stop());
    }
  });

  it("should share one pending close operation between concurrent stops", async () => {
    const server = new GraphQLServer();
    const nodeServer = createServer();
    let finishClose: ((error?: Error) => void) | undefined;
    const close = vi.spyOn(nodeServer, "close").mockImplementation((callback) => {
      finishClose = callback;
      return nodeServer;
    });
    Reflect.set(server, "server", nodeServer);

    const first = server.stop();
    const second = server.stop();
    finishClose?.();
    await withinShutdownDeadline(Promise.all([first, second]));

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("should reject every concurrent stop with the same close error", async () => {
    const server = new GraphQLServer();
    const nodeServer = createServer();
    const closeError = new Error("close failed");
    let finishClose: ((error?: Error) => void) | undefined;
    vi.spyOn(nodeServer, "close").mockImplementation((callback) => {
      finishClose = callback;
      return nodeServer;
    });
    Reflect.set(server, "server", nodeServer);

    const outcomes = Promise.allSettled([server.stop(), server.stop()]);
    finishClose?.(closeError);

    await expect(withinShutdownDeadline(outcomes)).resolves.toEqual([
      { status: "rejected", reason: closeError },
      { status: "rejected", reason: closeError },
    ]);
  });

  it("should reject with the original close callback error", async () => {
    const server = new GraphQLServer();
    const nodeServer = createServer();
    const closeError = new Error("close failed");
    vi.spyOn(nodeServer, "close").mockImplementation((callback) => {
      callback?.(closeError);
      return nodeServer;
    });
    Reflect.set(server, "server", nodeServer);

    await expect(server.stop()).rejects.toBe(closeError);
  });

  it("should clear the server reference after a close callback error", async () => {
    const server = new GraphQLServer();
    const nodeServer = createServer();
    vi.spyOn(nodeServer, "close").mockImplementation((callback) => {
      callback?.(new Error("close failed"));
      return nodeServer;
    });
    Reflect.set(server, "server", nodeServer);

    await server.stop().catch(() => undefined);

    expect(Reflect.get(server, "server")).toBeNull();
  });
});

async function withinShutdownDeadline<T>(operation: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Shutdown test exceeded 1000 ms")), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

describe("GraphQLServer integration", () => {
  const server = new GraphQLServer({
    schemaOptions: {
      resolvers: [UserResolver],
      autoDiscover: false,
    },
  });

  beforeAll(async () => {
    Container.reset();
    await server.initialize();
  });

  afterAll(async () => {
    await server.stop();
  });

  it("should compile schema successfully", () => {
    expect(server).not.toBeNull();
  });

  it("should execute hello query", async () => {
    const handler = server.getHandler();
    const request = new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `
          query {
            hello
          }
        `,
      }),
    });

    const response = await handler(request);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.errors).toBeUndefined();
    expect(data.data.hello).toBe("Hello, GraphQL!");
  });

  it.each([true, false])(
    "executes fragments with directive variables (%s)",
    async (includeEmail) => {
      const response = await server.getHandler()(
        new Request("http://localhost/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query Users($includeEmail: Boolean!) {
          getUsers { ...UserFields }
        }
        fragment UserFields on User {
          name
          email @include(if: $includeEmail)
        }`,
            variables: { includeEmail },
          }),
        }),
      );
      const result = await response.json();

      expect(response.status).toBe(200);
      expect(result.errors).toBeUndefined();
      expect(result.data.getUsers).toEqual(
        includeEmail
          ? [
              { name: "Alice", email: "alice@example.com" },
              { name: "Bob", email: "bob@example.com" },
            ]
          : [{ name: "Alice" }, { name: "Bob" }],
      );
    },
  );

  it("should execute users query returning array", async () => {
    const handler = server.getHandler();
    const request = new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `
          query {
            getUsers {
              id
              name
              email
            }
          }
        `,
      }),
    });

    const response = await handler(request);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.errors).toBeUndefined();
    expect(Array.isArray(data.data.getUsers)).toBe(true);
    expect(data.data.getUsers.length).toBe(2);
    expect(data.data.getUsers[0].name).toBe("Alice");
    expect(data.data.getUsers[1].name).toBe("Bob");
  });

  it("should execute user query with arguments", async () => {
    const handler = server.getHandler();
    const request = new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `
          query {
            getUsers {
              id
              name
              email
            }
          }
        `,
      }),
    });

    const response = await handler(request);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.errors).toBeUndefined();
    expect(Array.isArray(data.data.getUsers)).toBe(true);
    expect(data.data.getUsers[0].id).toBe("1");
  });

  it("should handle invalid query gracefully", async () => {
    const handler = server.getHandler();
    const request = new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `
          query {
            nonExistentField
          }
        `,
      }),
    });

    const response = await handler(request);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.errors).not.toBeNull();
    expect(Array.isArray(data.errors)).toBe(true);
  });

  it("should start and stop server", async () => {
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
    });

    await testServer.initialize();
    await testServer.start(0);

    const handler = testServer.getHandler();
    expect(typeof handler).toBe("function");

    await testServer.stop();
  });

  it("should preserve every Set-Cookie response header", async () => {
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
    });

    await testServer.initialize();

    const headers = new Headers({ "x-test-header": "preserved" });
    headers.append("set-cookie", "session=session-token; HttpOnly; Path=/");
    headers.append("set-cookie", "csrf=csrf-token; SameSite=Strict; Path=/");
    Reflect.set(
      Reflect.get(testServer, "yoga"),
      "fetch",
      async () => new Response("ok", { headers }),
    );

    await testServer.start(0);

    try {
      const response = await fetch(`http://localhost:${listeningPort(testServer)}/graphql`);

      expect(response.headers.getSetCookie()).toEqual([
        "session=session-token; HttpOnly; Path=/",
        "csrf=csrf-token; SameSite=Strict; Path=/",
      ]);
      expect(response.headers.get("x-test-header")).toBe("preserved");
    } finally {
      await testServer.stop();
    }
  });

  it("should abort GraphQL execution and return a stable timeout Problem", async () => {
    let executionSignal: AbortSignal | undefined;
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
      requestTimeoutMs: 100,
    });

    await testServer.initialize();
    Reflect.set(Reflect.get(testServer, "yoga"), "fetch", async (request: Request) => {
      executionSignal = request.signal;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return new Response("late response");
    });
    await testServer.start(0);

    try {
      const response = await fetch(`http://localhost:${listeningPort(testServer)}/graphql`);
      const responseBody = await response.text();

      expect(response.status).toBe(500);
      expect(response.headers.get("content-type")).toContain("application/problem+json");
      expect(JSON.parse(responseBody)).toMatchObject({
        code: "transports-graphql/request-timeout",
        status: 500,
      });
      expect(executionSignal?.aborted).toBe(true);
    } finally {
      await testServer.stop();
    }
  });

  it("should propagate the timeout signal through Yoga to the active resolver", async () => {
    const logger = createLoggerMock();
    Container.set(Logger, logger);
    let resolveExecutionSignal: ((signal: AbortSignal) => void) | undefined;
    const executionSignalPromise = new Promise<AbortSignal>((resolve) => {
      resolveExecutionSignal = resolve;
    });
    let resolverAborted = false;

    @Resolver()
    class TimeoutResolver {
      @Query(() => String)
      slow(@Ctx() context: { request: Request }): Promise<string> {
        const signal = context.request.signal;
        resolveExecutionSignal?.(signal);
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              resolverAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
    }

    const testServer = new GraphQLServer({
      schemaOptions: { resolvers: [TimeoutResolver], autoDiscover: false },
      requestTimeoutMs: 100,
    });

    await testServer.start(0);

    try {
      const responsePromise = fetch(`http://localhost:${listeningPort(testServer)}/graphql`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "{ slow }" }),
      });
      const executionSignal = await executionSignalPromise;
      const response = await responsePromise;
      const responseBody = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(500);
      expect(responseBody).toMatchObject({
        code: "transports-graphql/request-timeout",
        status: 500,
      });
      expect(executionSignal.aborted).toBe(true);
      expect(resolverAborted).toBe(true);
      expect(logger.error).toHaveBeenCalledWith("GraphQL request failed", {
        phase: "yoga-execution",
        problemCode: "transports-graphql/request-timeout",
      });
    } finally {
      await testServer.stop();
      Container.reset();
    }
  });

  it("should release the deadline and disconnect listeners after a normal request", async () => {
    const requestOnceSpy = vi.spyOn(IncomingMessage.prototype, "once");
    const requestOffSpy = vi.spyOn(IncomingMessage.prototype, "off");
    const responseOnceSpy = vi.spyOn(ServerResponse.prototype, "once");
    const responseOffSpy = vi.spyOn(ServerResponse.prototype, "off");
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
      requestTimeoutMs: 1_000,
    });

    await testServer.start(0);

    try {
      const response = await fetch(`http://localhost:${listeningPort(testServer)}/graphql`);
      await response.text();

      const timeoutCallIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 1_000);
      const timeoutHandle = setTimeoutSpy.mock.results[timeoutCallIndex]?.value;
      const requestAbortListener = requestOnceSpy.mock.calls.find(
        ([eventName, listener]) =>
          eventName === "aborted" &&
          typeof listener === "function" &&
          listener.name === "onRequestAborted",
      )?.[1];
      const responseCloseListener = responseOnceSpy.mock.calls.find(
        ([eventName, listener]) =>
          eventName === "close" &&
          typeof listener === "function" &&
          listener.name === "onResponseClose",
      )?.[1];

      expect(timeoutCallIndex).toBeGreaterThanOrEqual(0);
      expect(timeoutHandle).toBeDefined();
      expect(requestAbortListener).toBeDefined();
      expect(responseCloseListener).toBeDefined();
      await vi.waitFor(() => {
        expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutHandle);
        expect(requestOffSpy).toHaveBeenCalledWith("aborted", requestAbortListener);
        expect(responseOffSpy).toHaveBeenCalledWith("close", responseCloseListener);
      });
    } finally {
      await testServer.stop();
      requestOnceSpy.mockRestore();
      requestOffSpy.mockRestore();
      responseOnceSpy.mockRestore();
      responseOffSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it("should abort execution and clear its deadline when the client disconnects", async () => {
    const logger = createLoggerMock();
    Container.set(Logger, logger);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    let resolveExecutionSignal: ((signal: AbortSignal) => void) | undefined;
    const executionSignalPromise = new Promise<AbortSignal>((resolve) => {
      resolveExecutionSignal = resolve;
    });
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
      requestTimeoutMs: 60_000,
    });

    await testServer.initialize();
    Reflect.set(Reflect.get(testServer, "yoga"), "fetch", async (request: Request) => {
      const signal = request.signal;
      resolveExecutionSignal?.(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    await testServer.start(0);

    const request = httpRequest({
      host: "localhost",
      port: listeningPort(testServer),
      path: "/graphql",
    });
    request.on("error", () => undefined);

    try {
      request.end();
      const executionSignal = await executionSignalPromise;
      const timeoutCallIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 60_000);
      const timeoutHandle = setTimeoutSpy.mock.results[timeoutCallIndex]?.value;

      request.destroy();

      await vi.waitFor(() => {
        expect(executionSignal.aborted).toBe(true);
        expect(getEventListeners(executionSignal, "abort")).toHaveLength(0);
        expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutHandle);
      });
      expect(logger.error).toHaveBeenCalledWith(
        "GraphQL request failed",
        expect.objectContaining({ phase: "yoga-execution" }),
      );
    } finally {
      request.destroy();
      await testServer.stop();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      Container.reset();
    }
  });

  it("should throw a typed problem when no schema is configured", async () => {
    const testServer = new GraphQLServer();

    await expect(testServer.initialize()).rejects.toBeInstanceOf(GraphQLSchemaNotConfiguredProblem);
  });

  it("should throw a typed problem when handler is requested before initialize", () => {
    const testServer = new GraphQLServer();

    expect(() => testServer.getHandler()).toThrow(GraphQLServerNotInitializedProblem);
  });

  it("should throw a typed problem when schema compilation has no resolvers", async () => {
    const testServer = new GraphQLServer({
      schemaOptions: {
        autoDiscover: false,
      },
    });

    await expect(testServer.initialize()).rejects.toBeInstanceOf(
      GraphQLResolversNotConfiguredProblem,
    );
  });

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    0,
    0.5,
    2_147_483_648,
    null as unknown as number,
  ])(
    "should reject unsafe requestTimeoutMs configuration %s during construction",
    (requestTimeoutMs) => {
      const construct = () => new GraphQLServer({ requestTimeoutMs });

      expect(construct).toThrow(GraphQLRequestTimeoutConfigurationProblem);
      expect(construct).toThrow("requestTimeoutMs must be an integer between 1 and 2147483647");
    },
  );

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    0,
    0.5,
    2 ** 53,
    null as unknown as number,
  ])(
    "should reject unsafe maxBodySizeBytes configuration %s during initialization",
    async (maxBodySizeBytes) => {
      const testServer = new GraphQLServer({
        schemaOptions: {
          resolvers: [UserResolver],
          autoDiscover: false,
        },
        maxBodySizeBytes,
      });

      await expect(testServer.initialize()).rejects.toMatchObject({
        code: "transports-graphql/body-limit-invalid-configuration",
        category: "InternalServerError",
        detail: "maxBodySizeBytes must be a finite positive safe integer",
      });
      await expect(testServer.initialize()).rejects.toBeInstanceOf(
        GraphQLBodyLimitConfigurationProblem,
      );
    },
  );

  it("should enforce the exact byte boundary for buffered and streamed bodies", async () => {
    const body = JSON.stringify({ query: "{ hello } # 😀" });
    const limit = Buffer.byteLength(body);
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
      maxBodySizeBytes: limit,
    });

    await testServer.start(0);

    try {
      const bufferedAtLimit = await fetch(`http://localhost:${listeningPort(testServer)}/graphql`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const bufferedOverLimit = await fetch(
        `http://localhost:${listeningPort(testServer)}/graphql`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: `${body} `,
        },
      );
      const multibyteOffset = body.indexOf("😀");
      const streamedAtLimit = await sendChunkedRequest(listeningPort(testServer), [
        body.slice(0, multibyteOffset),
        body.slice(multibyteOffset),
      ]);
      const streamedOverLimit = await sendChunkedRequest(listeningPort(testServer), [body, " "]);

      expect(bufferedAtLimit.status).toBe(200);
      expect(bufferedOverLimit.status).toBe(413);
      expect(streamedAtLimit.status).toBe(200);
      expect(streamedOverLimit.status).toBe(413);
    } finally {
      await testServer.stop();
    }
  });

  it("should reject oversized request bodies with 413", async () => {
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
      maxBodySizeBytes: 32,
    });

    await testServer.initialize();
    await testServer.start(0);

    const response = await fetch(`http://localhost:${listeningPort(testServer)}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "{ hello }",
        padding: "x".repeat(128),
      }),
    });

    expect(response.status).toBe(413);
    expect(response.headers.get("content-type")).toContain("application/problem+json");

    const problem = (await response.json()) as { code: string; detail: string; title: string };

    expect(problem.code).toBe("transports-graphql/request-body-too-large");
    expect(problem.title).toBe("Payload Too Large");
    expect(problem.detail).toContain("Payload Too Large");

    await testServer.stop();
  });

  it.each([
    { name: "missing HTTP/1.0 Host", version: "1.0", host: undefined, authority: "localhost" },
    { name: "unbracketed IPv6 Host", version: "1.1", host: "::1", authority: "localhost" },
    { name: "invalid character in Host", version: "1.1", host: "bad host", authority: "localhost" },
    {
      name: "embedded tab in Host",
      version: "1.1",
      host: "exa\tmple.test",
      authority: "localhost",
    },
    { name: "malformed bracketed Host", version: "1.1", host: "[", authority: "localhost" },
    { name: "userinfo in Host", version: "1.1", host: "user@localhost", authority: "localhost" },
    { name: "path in Host", version: "1.1", host: "example.test/path", authority: "localhost" },
    {
      name: "valid Host",
      version: "1.1",
      host: "example.test:8080",
      authority: "example.test:8080",
    },
  ])(
    "should resolve $name to $authority and execute the request",
    async ({ version, host, authority }) => {
      const testServer = new GraphQLServer({
        schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
      });
      await testServer.initialize();
      const yogaHandler = vi.fn(async (request: Request) => new Response(request.url));
      Reflect.set(Reflect.get(testServer, "yoga"), "fetch", yogaHandler);
      await testServer.start(0);

      try {
        const hostHeader = host === undefined ? "" : `Host: ${host}\r\n`;
        const response = await sendRawHttpRequest(
          listeningPort(testServer),
          `GET /graphql?query=test HTTP/${version}\r\n${hostHeader}Connection: close\r\n\r\n`,
        );

        expect(response).toContain("200 OK");
        expect(response.split("\r\n\r\n")[1]).toBe(`http://${authority}/graphql?query=test`);
        expect(yogaHandler).toHaveBeenCalledOnce();
      } finally {
        await testServer.stop();
      }
    },
  );

  it("should redact invalid absolute request-target failures", async () => {
    const logger = createLoggerMock();
    Container.set(Logger, logger);
    const testServer = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
    });
    await testServer.start(0);

    try {
      const response = await sendRawHttpRequest(
        listeningPort(testServer),
        "GET http://[/graphql HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
      );

      expect(response).toContain("HTTP/1.1 500 Internal Server Error");
      expect(JSON.parse(response.split("\r\n\r\n")[1] ?? "")).toMatchObject({
        code: "transports-graphql/request-handling-failed",
        detail: "An internal error occurred",
        status: 500,
      });
      expect(logger.error).toHaveBeenCalledWith("GraphQL request failed", {
        phase: "request-url",
        problemCode: "transports-graphql/request-handling-failed",
      });
    } finally {
      await testServer.stop();
      Container.reset();
    }
  });

  it.each([
    {
      name: "advertised Content-Length",
      framing: "Content-Length: 1000",
      body: "x",
      nextChunk: undefined,
    },
    {
      name: "incremental chunked body",
      framing: "Transfer-Encoding: chunked",
      body: "10\r\nxxxxxxxxxxxxxxxx\r\n",
      nextChunk: "1\r\nx\r\n",
    },
  ])(
    "should finish 413 and destroy the unfinished $name upload",
    async ({ framing, body, nextChunk }) => {
      const testServer = new GraphQLServer({
        schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
        maxBodySizeBytes: 16,
      });
      await testServer.start(0);
      const nodeServer = Reflect.get(testServer, "server") as Server;
      const destruction: { error: Error | undefined; finished: boolean }[] = [];
      let receivedFirstChunk: (() => void) | undefined;
      const firstChunk = new Promise<void>((resolve) => {
        receivedFirstChunk = resolve;
      });
      nodeServer.once("request", (request, response) => {
        if (nextChunk !== undefined) {
          const emit = request.emit;
          vi.spyOn(request, "emit").mockImplementation(function (
            this: IncomingMessage,
            event: string | symbol,
            ...args: unknown[]
          ) {
            const emitted = emit.call(this, event, ...args);
            if (event === "data") receivedFirstChunk?.();
            return emitted;
          });
        }
        const destroy = request.destroy;
        vi.spyOn(request, "destroy").mockImplementation(function (
          this: IncomingMessage,
          error?: Error,
        ) {
          destruction.push({ error, finished: response.writableFinished });
          return destroy.call(this, error);
        });
      });

      try {
        const response = await sendRawHttpRequest(
          listeningPort(testServer),
          `POST /graphql HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nConnection: keep-alive\r\n${framing}\r\n\r\n${body}`,
          {
            unfinished: true,
            continuation:
              nextChunk === undefined ? undefined : { after: firstChunk, data: nextChunk },
          },
        );

        expect(response).toContain("HTTP/1.1 413 Payload Too Large");
        expect(response.toLowerCase()).toContain("connection: close");
        expect(JSON.parse(response.split("\r\n\r\n")[1] ?? "")).toMatchObject({
          code: "transports-graphql/request-body-too-large",
          status: 413,
          title: "Payload Too Large",
        });
        expect(destruction).toContainEqual({ error: undefined, finished: true });
      } finally {
        await testServer.stop();
      }
    },
  );

  it("should destroy an oversized upload when writing its 413 response fails", async () => {
    const testServer = new GraphQLServer({
      schemaOptions: { resolvers: [UserResolver], autoDiscover: false },
      maxBodySizeBytes: 16,
    });
    await testServer.start(0);
    const nodeServer = Reflect.get(testServer, "server") as Server;
    const destruction: { error: Error | undefined; finished: boolean }[] = [];
    nodeServer.once("request", (request, response) => {
      const destroy = request.destroy;
      vi.spyOn(request, "destroy").mockImplementation(function (
        this: IncomingMessage,
        error?: Error,
      ) {
        destruction.push({ error, finished: response.writableFinished });
        return destroy.call(this, error);
      });
      vi.spyOn(response, "end").mockImplementation(function (this: ServerResponse) {
        this.flushHeaders();
        Object.defineProperties(this, {
          writableEnded: { configurable: true, value: true },
          writableFinished: { configurable: true, value: false },
        });
        setImmediate(() => this.emit("error", new Error("response write failed")));
        return this;
      });
    });

    try {
      await sendRawHttpRequest(
        listeningPort(testServer),
        "POST /graphql HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\nContent-Length: 1000\r\n\r\nx",
        { unfinished: true },
      );

      expect(destruction).toContainEqual({ error: undefined, finished: false });
    } finally {
      await testServer.stop();
    }
  });

  it("should preserve safe Problem details when Yoga rejects", async () => {
    const logger = createLoggerMock();
    Container.set(Logger, logger);
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
    });

    await testServer.initialize();
    Reflect.set(Reflect.get(testServer, "yoga"), "fetch", async () => {
      throw new TestGraphQLProblem(
        "ACCESS_DENIED",
        ProblemCategory.Forbidden,
        "You cannot access this tenant",
        { reason: "tenant mismatch", providerSecret: "secret" },
      );
    });
    await testServer.start(0);

    try {
      const response = await fetch(`http://localhost:${listeningPort(testServer)}/graphql`);
      const problem = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(403);
      expect(problem).toMatchObject({
        code: "ACCESS_DENIED",
        detail: "You cannot access this tenant",
        reason: "tenant mismatch",
        status: 403,
      });
      expect(problem).not.toHaveProperty("providerSecret");
      expect(logger.error).toHaveBeenCalledWith("GraphQL request failed", {
        phase: "yoga-execution",
        problemCode: "ACCESS_DENIED",
      });
    } finally {
      await testServer.stop();
      Container.reset();
    }
  });

  it("should replace Yoga rejections with one stable internal failure", async () => {
    const logger = createLoggerMock();
    Container.set(Logger, logger);
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
    });

    await testServer.initialize();
    Reflect.set(Reflect.get(testServer, "yoga"), "fetch", async () => {
      throw new Error("provider credential leaked");
    });
    await testServer.start(0);

    try {
      const response = await fetch(`http://localhost:${listeningPort(testServer)}/graphql`);
      const responseBody = await response.text();

      expect(response.status).toBe(500);
      expect(JSON.parse(responseBody)).toEqual({
        type: "about:blank",
        title: "Internal Server Error",
        status: 500,
        code: "transports-graphql/request-handling-failed",
        detail: "An internal error occurred",
      });
      expect(responseBody).not.toContain("provider credential leaked");
      expect(logger.error).toHaveBeenCalledWith("GraphQL request failed", {
        phase: "yoga-execution",
        problemCode: "transports-graphql/request-handling-failed",
      });
    } finally {
      await testServer.stop();
      Container.reset();
    }
  });

  it("should replace response streaming failures without stale response headers", async () => {
    const logger = createLoggerMock();
    Container.set(Logger, logger);
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
    });

    await testServer.initialize();
    const yogaResponse = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("stream provider secret"));
        },
      }),
      {
        headers: {
          "content-length": "999",
          "set-cookie": "session=should-not-be-sent",
          "x-yoga-response": "should-not-be-sent",
        },
      },
    );
    Reflect.set(Reflect.get(testServer, "yoga"), "fetch", async () => yogaResponse);
    await testServer.start(0);

    try {
      const response = await fetch(`http://localhost:${listeningPort(testServer)}/graphql`);
      const responseBody = await response.text();

      expect(response.status).toBe(500);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("x-yoga-response")).toBeNull();
      expect(responseBody).not.toContain("stream provider secret");
      expect(JSON.parse(responseBody)).toMatchObject({
        code: "transports-graphql/request-handling-failed",
        status: 500,
      });
      expect(logger.error).toHaveBeenCalledWith("GraphQL request failed", {
        phase: "response-body",
        problemCode: "transports-graphql/request-handling-failed",
      });
    } finally {
      await testServer.stop();
      Container.reset();
    }
  });

  it("should destroy a committed response after an asynchronous write failure", async () => {
    const logger = createLoggerMock();
    Container.set(Logger, logger);
    const destroySpy = vi.spyOn(ServerResponse.prototype, "destroy");
    const endSpy = vi
      .spyOn(ServerResponse.prototype, "end")
      .mockImplementationOnce(function (this: ServerResponse) {
        this.flushHeaders();
        Object.defineProperties(this, {
          writableEnded: { configurable: true, value: true },
          writableFinished: { configurable: true, value: false },
        });
        setImmediate(() => this.emit("error", new Error("socket write provider secret")));
        return this;
      });
    const testServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [UserResolver],
        autoDiscover: false,
      },
    });

    await testServer.start(0);

    try {
      await expect(
        fetch(`http://localhost:${listeningPort(testServer)}/graphql`).then((response) =>
          response.text(),
        ),
      ).rejects.toThrow();
      await vi.waitFor(() => {
        expect(logger.error).toHaveBeenCalledWith("GraphQL request failed", {
          phase: "response-write",
          problemCode: "transports-graphql/request-handling-failed",
        });
        expect(destroySpy).toHaveBeenCalled();
      });
    } finally {
      endSpy.mockRestore();
      destroySpy.mockRestore();
      await testServer.stop();
      Container.reset();
    }
  });

  describe("Problem masking", () => {
    const problemServer = new GraphQLServer({
      schemaOptions: {
        resolvers: [ProblemResolver],
        autoDiscover: false,
      },
    });

    beforeAll(async () => {
      await problemServer.initialize();
    });

    afterAll(async () => {
      await problemServer.stop();
    });

    it("should redact public resolver Problems", async () => {
      const { response, data } = await executeQuery(problemServer, "{ publicProblem }");

      expect(response.status).toBe(200);
      expect(data.errors[0].message).toBe("Email is invalid");
      expect(data.errors[0].extensions).toMatchObject({
        code: "GRAPHQL_INPUT_INVALID",
        status: 422,
        title: "Validation Error",
        field: "email",
      });
      expect(data.errors[0].extensions).not.toHaveProperty("requestId");
      expect(data.errors[0].extensions).not.toHaveProperty("traceId");
      expect(data.errors[0].extensions).not.toHaveProperty("diagnostics");
      expect(data.errors[0].extensions).not.toHaveProperty("redactionPolicy");
      expect(JSON.stringify(data.errors[0])).not.toContain("request-secret");
      expect(JSON.stringify(data.errors[0])).not.toContain("trace-secret");
      expect(JSON.stringify(data.errors[0])).not.toContain("provider-secret");
    });

    it("should retain safe-message resolver Problems", async () => {
      const { data } = await executeQuery(problemServer, "{ safeMessageProblem }");

      expect(data.errors[0].message).toBe("You cannot access this tenant");
      expect(data.errors[0].extensions).toMatchObject({
        code: "ACCESS_DENIED",
        status: 403,
        reason: "tenant mismatch",
      });
      expect(data.errors[0].extensions).not.toHaveProperty("providerSecret");
    });

    it("should redact operator-only resolver Problems", async () => {
      const { data } = await executeQuery(problemServer, "{ operatorOnlyProblem }");

      expect(data.errors[0].message).toBe("An internal error occurred");
      expect(data.errors[0].extensions).toEqual({
        code: "transports-graphql/schema-not-configured",
        status: 500,
        title: "Internal Server Error",
        type: "about:blank",
      });
    });

    it("should use category fallback for unknown resolver Problem codes", async () => {
      const { data } = await executeQuery(problemServer, "{ unknownProblem }");

      expect(data.errors[0].message).toBe("User 123 was not found");
      expect(data.errors[0].extensions).toMatchObject({
        code: "example/user-not-found",
        status: 404,
        reason: "deleted",
      });
      expect(data.errors[0].extensions).not.toHaveProperty("diagnostics");
    });

    it("should redact wrapped Problems and preserve their GraphQL path", async () => {
      const { data } = await executeQuery(problemServer, "{ wrappedProblem }");

      expect(data.errors[0].message).toBe("Wrapped email is invalid");
      expect(data.errors[0].path).toEqual(["wrappedProblem"]);
      expect(data.errors[0].extensions).toMatchObject({
        code: "GRAPHQL_INPUT_INVALID",
        field: "email",
      });
      expect(data.errors[0].extensions).not.toHaveProperty("diagnostics");
    });

    it("should keep Yoga masking for non-Problem errors", async () => {
      const { data } = await executeQuery(problemServer, "{ unhandledProblem }");

      expect(data.errors[0].message).toBe("Unexpected error.");
      expect(data.errors[0].message).not.toContain("provider secret");
    });

    it("should redact Problems thrown while creating context", async () => {
      const contextServer = new GraphQLServer({
        schemaOptions: {
          resolvers: [ProblemResolver],
          autoDiscover: false,
        },
        context: () => {
          throw new TestGraphQLProblem(
            "transports-graphql/schema-not-configured",
            ProblemCategory.InternalServerError,
            "Context provider secret",
            { diagnostics: "context-secret" },
          );
        },
      });

      await contextServer.initialize();

      try {
        const { data } = await executeQuery(contextServer, "{ publicProblem }");

        expect(data.errors[0].message).toBe("An internal error occurred");
        expect(data.errors[0].extensions).toEqual({
          code: "transports-graphql/schema-not-configured",
          status: 500,
          title: "Internal Server Error",
          type: "about:blank",
        });
        expect(JSON.stringify(data.errors[0])).not.toContain("context-secret");
      } finally {
        await contextServer.stop();
      }
    });

    it("should redact every Croco Problem before Yoga logs it", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const contextServer = new GraphQLServer({
        schemaOptions: {
          resolvers: [ProblemResolver],
          autoDiscover: false,
        },
        context: () => {
          throw new TestGraphQLProblem(
            "transports-graphql/schema-not-configured",
            ProblemCategory.InternalServerError,
            "Context provider secret",
            { diagnostics: "context-secret" },
          );
        },
      });

      await contextServer.initialize();

      try {
        await executeQuery(problemServer, "{ publicProblem }");
        await executeQuery(problemServer, "{ safeMessageProblem }");
        await executeQuery(problemServer, "{ operatorOnlyProblem }");
        await executeQuery(problemServer, "{ unknownProblem }");
        await executeQuery(problemServer, "{ wrappedProblem }");
        await executeQuery(contextServer, "{ publicProblem }");

        const loggedErrors = errorSpy.mock.calls
          .flat()
          .map((value) =>
            value instanceof GraphQLError
              ? JSON.stringify({
                  extensions: value.extensions,
                  message: value.message,
                  name: value.name,
                })
              : String(value),
          )
          .join("\n");

        expect(loggedErrors).toContain("An internal error occurred");
        for (const secret of [
          "request-secret",
          "trace-secret",
          "provider-secret",
          "providerSecret",
          "Database password is invalid",
          "database password is invalid",
          "store:primary",
          "Wrapped provider secret",
          "Context provider secret",
          "context-secret",
        ]) {
          expect(loggedErrors).not.toContain(secret);
        }
      } finally {
        await contextServer.stop();
        errorSpy.mockRestore();
      }
    });

    it("should preserve configured Yoga plugins", async () => {
      let pluginExecuted = false;
      const pluginServer = new GraphQLServer({
        schemaOptions: {
          resolvers: [ProblemResolver],
          autoDiscover: false,
        },
        plugins: [
          {
            onExecute() {
              pluginExecuted = true;
            },
          },
        ],
      });

      await pluginServer.initialize();

      try {
        await executeQuery(pluginServer, "{ publicProblem }");
        expect(pluginExecuted).toBe(true);
      } finally {
        await pluginServer.stop();
      }
    });
  });

  describe("Container-resolved GraphQLAuthGuard", () => {
    const verifiedUser = { id: "authenticated-user" };
    const verifier = vi.fn();
    const resolverExecuted = vi.fn();
    let authServer: GraphQLServer;

    @Resolver()
    class AuthenticatedResolver {
      @Query(() => String)
      @UseGuards(GraphQLAuthGuard)
      authenticatedQuery(@Ctx() context: { user: typeof verifiedUser }): string {
        resolverExecuted(context.user);
        return context.user.id;
      }

      @Mutation(() => String)
      @UseGuards(GraphQLAuthGuard)
      authenticatedMutation(@Ctx() context: { user: typeof verifiedUser }): string {
        resolverExecuted(context.user);
        return context.user.id;
      }
    }

    beforeEach(async () => {
      Container.reset();
      verifier.mockReset();
      resolverExecuted.mockReset();
      Container.register(GraphQLAuthGuard, "singleton");
      Container.set(GRAPHQL_AUTH_GUARD_OPTIONS, { verifier });
      authServer = new GraphQLServer({
        schemaOptions: { resolvers: [AuthenticatedResolver], autoDiscover: false },
      });
      await authServer.initialize();
    });

    afterEach(async () => {
      await authServer.stop();
      Container.reset();
    });

    it.each([
      ["query", "authenticatedQuery"],
      ["mutation", "authenticatedMutation"],
    ])("should inject configured auth options for a protected %s", async (operation, field) => {
      verifier.mockResolvedValue(verifiedUser);

      const { data } = await executeQuery(authServer, `${operation} { ${field} }`, {
        authorization: "Bearer valid-token",
      });

      expect(data.errors).toBeUndefined();
      expect(data.data).toEqual({ [field]: verifiedUser.id });
      expect(verifier).toHaveBeenCalledExactlyOnceWith("valid-token");
      expect(resolverExecuted).toHaveBeenCalledExactlyOnceWith(verifiedUser);
      expect(resolverExecuted.mock.calls[0][0]).toBe(verifiedUser);
    });

    it.each([
      ["query", "authenticatedQuery"],
      ["mutation", "authenticatedMutation"],
    ])(
      "should reject a protected %s without a token before executing its resolver",
      async (operation, field) => {
        const { data } = await executeQuery(authServer, `${operation} { ${field} }`);

        expect(data.data).toBeNull();
        expect(data.errors[0].extensions).toMatchObject({
          code: "protocols-graphql/auth-missing-header",
          status: 401,
        });
        expect(verifier).not.toHaveBeenCalled();
        expect(resolverExecuted).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["query", "authenticatedQuery"],
      ["mutation", "authenticatedMutation"],
    ])(
      "should reject a protected %s with an invalid token before executing its resolver",
      async (operation, field) => {
        verifier.mockResolvedValue(null);

        const { data } = await executeQuery(authServer, `${operation} { ${field} }`, {
          authorization: "Bearer invalid-token",
        });

        expect(data.data).toBeNull();
        expect(data.errors[0].extensions).toMatchObject({
          code: "protocols-graphql/auth-invalid-token",
          status: 401,
        });
        expect(verifier).toHaveBeenCalledExactlyOnceWith("invalid-token");
        expect(resolverExecuted).not.toHaveBeenCalled();
      },
    );
  });

  describe("Declared policy execution", () => {
    beforeEach(() => {
      Container.reset();
      policyEvents.length = 0;
      Container.set(HeaderGuard, new HeaderGuard("Bearer admin"));
      Container.set(FirstPolicyInterceptor, new FirstPolicyInterceptor());
      Container.set(SecondPolicyInterceptor, new SecondPolicyInterceptor());
      Container.set(AllowFieldGuard, new AllowFieldGuard());
      Container.set(DenyFieldGuard, new DenyFieldGuard());
      Container.set(AllowSubscriptionGuard, new AllowSubscriptionGuard());
    });

    afterEach(() => {
      Container.reset();
    });

    it("should execute declared guards, roles, and interceptors in order", async () => {
      const policyServer = new GraphQLServer({
        schemaOptions: {
          resolvers: [PolicyResolver],
          autoDiscover: false,
        },
        context: () => ({ user: { roles: ["admin"] } }),
      });

      await policyServer.initialize();

      try {
        const { data } = await executeQuery(policyServer, "{ protectedValue }", {
          authorization: "Bearer admin",
        });

        expect(data.errors).toBeUndefined();
        expect(data.data.protectedValue).toBe("authorized");
        expect(policyEvents).toEqual([
          "guard",
          "first:before",
          "second:before",
          "resolver",
          "second:after",
          "first:after",
        ]);
      } finally {
        await policyServer.stop();
      }
    });

    it("should preserve Croco Problem semantics when a declared guard denies access", async () => {
      const policyServer = new GraphQLServer({
        schemaOptions: {
          resolvers: [PolicyResolver],
          autoDiscover: false,
        },
        context: () => ({ user: { roles: ["admin"] } }),
      });

      await policyServer.initialize();

      try {
        const { data } = await executeQuery(policyServer, "{ protectedValue }");

        expect(data.data).toBeNull();
        expect(data.errors[0]).toMatchObject({
          message: "Access denied by guard",
          extensions: {
            code: "protocols-graphql/guard-denied",
            status: 403,
          },
        });
        expect(policyEvents).toEqual(["guard"]);
      } finally {
        await policyServer.stop();
      }
    });

    it.each([
      { label: "different role in an array", roles: ["member"] },
      { label: "numeric claim", roles: 42 },
    ])("should deny access to a $label without a matching role", async ({ roles }) => {
      const policyServer = new GraphQLServer({
        schemaOptions: {
          resolvers: [PolicyResolver],
          autoDiscover: false,
        },
        context: () => ({ user: { roles } }),
      });

      await policyServer.initialize();

      try {
        const { data } = await executeQuery(policyServer, "{ protectedValue }", {
          authorization: "Bearer admin",
        });

        expect(data.data).toBeNull();
        expect(data.errors[0]).toMatchObject({
          message: "Access denied by guard",
          extensions: {
            code: "protocols-graphql/guard-denied",
            status: 403,
          },
        });
        expect(policyEvents).toEqual(["guard"]);
      } finally {
        await policyServer.stop();
      }
    });

    it("should match field-resolver policies to their parent GraphQL type", async () => {
      const policyServer = new GraphQLServer({
        schemaOptions: {
          resolvers: [
            PolicyFieldQueryResolver,
            PolicyPersonFieldResolver,
            PolicyOrganizationFieldResolver,
          ],
          autoDiscover: false,
        },
      });

      await policyServer.initialize();

      try {
        const { data } = await executeQuery(policyServer, "{ person { id } organization { id } }");

        expect(data.data).toEqual({ person: { id: "person" }, organization: null });
        expect(data.errors[0]).toMatchObject({
          path: ["organization", "id"],
          extensions: {
            code: "protocols-graphql/guard-denied",
            status: 403,
          },
        });
      } finally {
        await policyServer.stop();
      }
    });

    it("should enforce declared policy before a subscription acquires an iterator", async () => {
      let subscribeCalls = 0;
      const schema = await SchemaCompiler.compileSchema({
        resolvers: [PolicySubscriptionResolver],
        autoDiscover: false,
        pubSub: {
          publish: async () => undefined,
          subscribe: () => {
            subscribeCalls++;
            return {
              [Symbol.asyncIterator](): AsyncIterator<unknown> {
                return {
                  next: async () => new Promise<IteratorResult<unknown>>(() => undefined),
                };
              },
            };
          },
        },
      });

      const subscription = schema.getSubscriptionType()?.getFields()["policyUpdate"]?.subscribe;
      expect(subscription).toBeDefined();

      await expect(
        subscription?.(undefined, {}, { user: { roles: ["member"] } }, undefined as never),
      ).rejects.toMatchObject({
        code: "protocols-graphql/guard-denied",
        status: 403,
      });
      expect(subscribeCalls).toBe(0);
    });
  });
});

async function executeQuery(
  server: GraphQLServer,
  query: string,
  headers: Record<string, string> = {},
) {
  const response = await server.getHandler()(
    new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ query }),
    }),
  );

  return {
    response,
    data: await response.json(),
  };
}

function listeningPort(server: GraphQLServer): number {
  const address = (Reflect.get(server, "server") as Server).address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return address.port;
}

function sendRawHttpRequest(
  port: number,
  request: string,
  options: {
    readonly unfinished?: boolean;
    readonly continuation?: { readonly after: Promise<void>; readonly data: string };
  } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      if (options.unfinished) {
        socket.write(request);
        if (options.continuation !== undefined) {
          const continuation = options.continuation;
          void continuation.after.then(() => {
            if (!socket.destroyed) socket.write(continuation.data);
          });
        }
      } else {
        socket.end(request);
      }
    });
    let response = "";
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("Server did not close the request socket within 1000 ms"));
    }, 1_000);

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      response += chunk;
    });
    socket.on("close", () => {
      clearTimeout(timeout);
      resolve(response);
    });
    socket.on("error", reject);
  });
}

function sendChunkedRequest(
  port: number,
  chunks: readonly string[],
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "localhost",
        port,
        path: "/graphql",
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      (response) => {
        const responseChunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => responseChunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(responseChunks).toString(),
          });
        });
      },
    );

    request.on("error", reject);
    for (const chunk of chunks) {
      request.write(chunk);
    }
    request.end();
  });
}

describe("GraphQLServer request context", () => {
  beforeEach(() => {
    Container.reset();
    Container.register(RequestLedger, "request");
  });

  it("keeps the active Croco request context when the handler runs inside it", async () => {
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [RequestContextResolver], autoDiscover: false },
    });
    await server.initialize();
    const handler = server.getHandler();

    const result = await Context.run(
      { requestId: "req-outer", tenantId: "tenant-a", user: { id: "user-7" } },
      async () => {
        const outerLedgerId = Container.get(RequestLedger).id;
        const data = await readRequestContextData(await handler(graphqlRequest()));
        return { outerLedgerId, data };
      },
    );

    expect(result.data).toEqual({
      requestId: "req-outer",
      tenantId: "tenant-a",
      userId: "user-7",
      ledgerId: result.outerLedgerId,
    });
  });

  it("propagates tenant and user resolved by the server context factory to Croco services", async () => {
    const server = new GraphQLServer({
      schemaOptions: { resolvers: [RequestContextResolver], autoDiscover: false },
      context: () => ({ tenantId: "tenant-b", user: { id: "user-9" } }),
    });
    await server.initialize();

    const data = await readRequestContextData(await server.getHandler()(graphqlRequest()));

    expect(data).toMatchObject({ tenantId: "tenant-b", userId: "user-9" });
  });
});
