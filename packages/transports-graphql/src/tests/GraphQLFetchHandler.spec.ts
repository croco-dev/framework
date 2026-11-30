import { Context } from "@croco/framework-context";
import { buildSchema } from "graphql";
import { describe, expect, it } from "vitest";
import { createGraphQLFetchHandler } from "../fetch";

describe("GraphQL fetch handler", () => {
  it("rejects Node schema compilation options at the fetch boundary", () => {
    expect(() => {
      // @ts-expect-error Fetch requires a prepared schema instead of Node compilation options.
      createGraphQLFetchHandler({ schemaOptions: { autoDiscover: true } });
    }).toThrow(expect.objectContaining({ code: "transports-graphql/fetch-schema-required" }));
  });

  it("serves API responses without an HTML IDE or landing page", async () => {
    const handler = createGraphQLFetchHandler({
      schema: buildSchema("type Query { value: String }"),
    });
    const response = await handler(
      new Request("http://local/graphql", { headers: { accept: "text/html" } }),
    );
    expect(response.headers.get("content-type") ?? "").not.toContain("text/html");
  });

  it("rejects subscription schemas with an explicit diagnostic", () => {
    expect(() =>
      createGraphQLFetchHandler({
        schema: buildSchema("type Query { value: String } type Subscription { updates: String }"),
      }),
    ).toThrow(
      expect.objectContaining({ code: "transports-graphql/fetch-subscriptions-unsupported" }),
    );
  });

  it("preserves the host request scope and authenticated context in resolvers", async () => {
    const schema = buildSchema("type Query { value: String }");
    const field = schema.getQueryType()?.getFields().value;
    if (!field) throw new Error("Missing fixture field");
    const key = Symbol();
    field.resolve = async () => {
      await Promise.resolve();
      return `${Context.get()?.tenantId}:${Context.get()?.requestId}:${Context.getCache()?.get(key)}`;
    };
    const handler = createGraphQLFetchHandler({
      schema,
      context: () => ({ tenantId: "verified" }),
    });
    const response = await Context.run(
      { requestId: "host-request", tenantId: "host-tenant" },
      () => {
        Context.getCache()?.set(key, "host-scope");
        return handler(new Request("http://local/graphql?query={value}"));
      },
    );
    expect(await response.json()).toEqual({ data: { value: "verified:host-request:host-scope" } });
    expect(Context.get()).toBeNull();
  });
});

describe("GraphQL fetch handler CORS", () => {
  const crossOrigin = "https://other.example.com";

  function valueSchema() {
    const schema = buildSchema("type Query { value: String }");
    const field = schema.getQueryType()?.getFields().value;
    if (!field) throw new Error("Missing fixture field");
    field.resolve = () => "ok";
    return schema;
  }

  function preflight(origin = crossOrigin) {
    return new Request("https://api.example.com/graphql", {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
  }

  function query(headers: Record<string, string> = {}) {
    return new Request("https://api.example.com/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ query: "{ value }" }),
    });
  }

  function corsHeaders(response: Response) {
    return Object.fromEntries(
      [...response.headers].filter(
        ([name]) => name.startsWith("access-control-") || name === "vary",
      ),
    );
  }

  it("does not grant cross-origin access when cors is not configured", async () => {
    const handler = createGraphQLFetchHandler({ schema: valueSchema() });

    const preflightResponse = await handler(preflight());
    const queryResponse = await handler(query({ origin: crossOrigin }));

    expect(preflightResponse.status).toBe(405);
    expect(corsHeaders(preflightResponse)).toEqual({});
    expect(queryResponse.status).toBe(200);
    expect(corsHeaders(queryResponse)).toEqual({});
  });

  it("serves same-origin and Origin-less requests when cors is not configured", async () => {
    const handler = createGraphQLFetchHandler({ schema: valueSchema() });

    for (const request of [query(), query({ origin: "https://api.example.com" })]) {
      const response = await handler(request);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: { value: "ok" } });
    }
  });

  it("keeps reflecting any origin with credentials when cors is true", async () => {
    const handler = createGraphQLFetchHandler({ schema: valueSchema(), cors: true });

    const preflightResponse = await handler(preflight());
    const queryResponse = await handler(query({ origin: crossOrigin }));

    expect(preflightResponse.status).toBe(204);
    expect(corsHeaders(preflightResponse)).toEqual({
      "access-control-allow-origin": crossOrigin,
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "content-type",
      "access-control-allow-credentials": "true",
      vary: "Origin, Access-Control-Request-Headers",
    });
    expect(corsHeaders(queryResponse)).toEqual({
      "access-control-allow-origin": crossOrigin,
      "access-control-allow-credentials": "true",
      vary: "Origin",
    });
  });

  it.each([
    { kind: "object", cors: { origin: "https://app.example.com", credentials: true } },
    { kind: "factory", cors: () => ({ origin: ["https://app.example.com"] }) },
  ])("applies an explicit $kind cors configuration unchanged", async ({ cors }) => {
    const handler = createGraphQLFetchHandler({ schema: valueSchema(), cors });

    const preflightResponse = await handler(preflight("https://app.example.com"));
    const queryResponse = await handler(query({ origin: "https://app.example.com" }));

    expect(preflightResponse.status).toBe(204);
    expect(corsHeaders(preflightResponse)).toEqual({
      "access-control-allow-origin": "https://app.example.com",
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "content-type",
      "access-control-allow-credentials": "true",
      vary: "Access-Control-Request-Headers",
    });
    expect(queryResponse.status).toBe(200);
    expect(corsHeaders(queryResponse)).toEqual({
      "access-control-allow-origin": "https://app.example.com",
      "access-control-allow-credentials": "true",
    });
  });
});
