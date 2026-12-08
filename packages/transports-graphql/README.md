# @croco/transports-graphql

GraphQL schema compilation and server transport for Croco.

`@croco/transports-graphql` compiles code-first GraphQL resolver metadata into an
executable schema and serves it through GraphQL Yoga. It keeps the server runtime
separate from protocol-level resolver contracts.

## Public API

- `SchemaCompiler` - builds GraphQL schemas from resolver metadata.
- `GraphQLServer` - initializes and serves the GraphQL Yoga runtime.
- GraphQL transport Problems for missing schema, missing resolvers, initialization, and
  request-body failures.
- Server and schema compilation option types.

## Usage

```typescript
import { GraphQLServer, SchemaCompiler } from "@croco/transports-graphql";

const schema = await new SchemaCompiler().compile({ resolvers: [HealthResolver] });
const server = new GraphQLServer({ schema });
```

`maxBodySizeBytes` defaults to 1 MiB and must be a finite positive safe integer. The
server validates this option during initialization, before opening its listener, and
rejects invalid values with `transports-graphql/body-limit-invalid-configuration`.
Declared `Content-Length` values and actual streamed bytes use an inclusive boundary:
a request with exactly the configured number of bytes is accepted, while a request that
exceeds an otherwise valid limit is rejected with `transports-graphql/request-body-too-large`.

`requestTimeoutMs` optionally bounds the lifetime of Node-hosted requests created by
`GraphQLServer.start()`. It must be an integer from 1 through 2,147,483,647 and is validated
when the server is constructed. When the deadline expires, the request signal is aborted,
GraphQL execution is cancelled, and the Node adapter returns an `application/problem+json`
response with status 500 and code `transports-graphql/request-timeout`. Client disconnects
abort the same request signal. Omitting the option preserves the existing unbounded deadline.

## Cross-origin access

`GraphQLServer` and `createGraphQLFetchHandler` grant no cross-origin browser access unless
you pass `cors`. When `cors` is omitted, responses carry no `Access-Control-Allow-*` headers
and `OPTIONS` requests to the endpoint receive 405, so a browser page on another origin cannot
read GraphQL responses. Requests without an `Origin` header, such as server-to-server calls,
and same-origin pages, including GraphiQL on the Node server, work as before.

A single-page app or other browser client served from a different origin needs an explicit
allowlist. Load the origin from configuration in deployed apps:

```ts typecheck
import { createGraphQLFetchHandler } from "@croco/transports-graphql/fetch";
import { buildSchema } from "graphql";

const handler = createGraphQLFetchHandler({
  schema: buildSchema("type Query { health: String }"),
  cors: {
    origin: ["https://app.example.com"],
    credentials: true,
  },
});
```

`GraphQLServer` accepts the same `cors` option. Values are passed to GraphQL Yoga unchanged:
an options object whose `origin` is one origin or a list, or a function returning
per-request options. `cors: true` reflects every request origin with
`Access-Control-Allow-Credentials: true`, which lets any website send credentialed requests
and read the responses; use it only for public endpoints that do not rely on cookies or other
ambient credentials.

Schemas compiled through `SchemaCompiler` execute the `UseGuards`, `Roles`, and
`UseInterceptors` declarations recorded by `@croco/protocols-graphql`. Request
headers are available as `context.headers`, custom server context is preserved, and
declared policy providers are resolved from Croco `Container`. Guards and roles run
before a subscription acquires its async iterator; interceptors run for each resolved
subscription payload.

## Resolver dependencies

Compile a schema inside its owning `ApplicationRuntime.run()` after installing the
compiler-generated DI graph. The default schema container resolves registered resolvers
and their constructor dependencies through that application, including when execution
occurs later. Request-scoped resolvers require an active `Context.run()` for each request;
keep host callbacks bound to the application with `bindHostCallback()`. Disposing the
application makes retained schema resolution fail rather than creating new instances.

Explicit `container` objects and container getters retain TypeGraphQL semantics and
own their resolution and lifetime. With the default `autoDiscover: true`, selected
resolvers must be registered in the application; otherwise compilation fails with
`transports-graphql/resolver-container-required`.

For standalone manual classes, explicitly select `autoDiscover: false`. Registered
classes still resolve through Croco; unregistered classes use schema-local TypeGraphQL-style
instances constructed without arguments. This supports optional, default and rest
constructor parameters without guessing dependency requirements from JavaScript arity.
Supply a custom container or install a generated provider whenever constructor dependencies
are needed in manual mode.

## Failure Semantics

Resolver and context failures that are Croco `Problem` instances are converted through
the GraphQL protocol serializer before Yoga returns the GraphQL `errors` envelope. The
transport applies the same code-first, category-fallback redaction policy as HTTP:
public and safe-message Problems retain safe detail and allowlisted extensions, while
operator-only Problems return an opaque message with no Problem extensions.

Wrapped `GraphQLError` values use the same conversion when `originalError` is a Croco
`Problem`, retaining the GraphQL resolver path. Non-Problem errors continue through
Yoga's default masking behavior. User-provided Yoga plugins remain active. Runtime
errors do not expose `requestId`, `traceId`, telemetry, or `redactionPolicy` fields.
Yoga's server-side logger applies the same redaction to Croco Problems. Operators still
need deployment-specific secret handling for non-Problem failures.

## Verification

```bash
pnpm --filter @croco/transports-graphql test
pnpm --filter @croco/transports-graphql typecheck
```

## Workers fetch transport

Use `createGraphQLFetchHandler` from `@croco/transports-graphql/fetch` with a prepared
`GraphQLSchema` and `createCloudflareWorkersHost` from `@croco/preset-cloudflare/fetch`.
The fetch entrypoint avoids Node HTTP listeners and the filesystem-based code-first
compiler. Runtime guards and Problem conversion are available through
`@croco/protocols-graphql/fetch`. Existing Node server/schema compilation APIs remain on
the root entrypoint.

Workers requires `nodejs_compat` for Croco request scopes. Queries and mutations use
Yoga's native Request/Response path, preserving content negotiation, partial data,
Problem masking and response headers. The fetch-only entrypoint disables GraphiQL and
the landing page. It rejects a schema containing subscription fields with
`transports-graphql/fetch-subscriptions-unsupported`; subscription delivery, WebSockets,
incremental streaming and deployment certification are outside this support claim.
Node listener body limits and timers apply only to `GraphQLServer.start()`. Fetch hosts
own body admission and deadlines. Request abort signals reach Yoga; remote side effects
are not rolled back by cancelling a request.

See [Workers protocol conformance](../../examples/workers-protocols/README.md) for the
local workerd smoke, generated GraphQL SDK and native tRPC client evidence. This does
not certify a deployed Worker or the full SaaS Cloudflare profile.

### Standalone response lifetime

`GraphQLServer.getHandler()` retains its request scope until the returned response body
finishes, fails, is cancelled, or its request is aborted. Consume or cancel every response
body, including query and mutation responses. Delayed subscription iterator operations
retain the request ID and the tenant/user returned by the server context factory.
When called inside an existing Croco request scope, the handler inherits that scope;
its original owner remains responsible for disposal after response processing.
The Node listener continues to own its scope through socket streaming. The fetch-only
Workers entrypoint still rejects subscription schemas.

Await `GraphQLServer.stop()` to close the Node listener and run the current Yoga instance's
disposal hooks. This also applies when you call `initialize()` and serve requests through
`getHandler()`. Finish or cancel standalone requests before stopping. Concurrent stop calls
share one shutdown, and a disposal failure rejects with `transports-graphql/yoga-disposal-failed`.
To serve requests again, call `start()` or `initialize()` to create a fresh Yoga instance and
obtain a new handler with `getHandler()`. Each Yoga instance receives the same plugin objects
passed to the server constructor. A reusable plugin can allocate resources in `onYogaInit` and
release them in `onDispose`. For plugins that own single-use resources, construct a new
`GraphQLServer` with fresh plugin objects.

An abort before response return keeps its original rejection reason. Cancellation of a late
response runs in the original request context without delaying that rejection; cleanup
failures are reported separately.
