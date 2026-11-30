import type { GraphQLSchema } from "graphql";
import type { YogaServerOptions } from "graphql-yoga";
import type { BuildSchemaOptions } from "type-graphql";

export type ContainerType = BuildSchemaOptions["container"];

export type SchemaCompileOptions = {
  resolvers?: Function[];
  autoDiscover?: boolean;
  container?: ContainerType;
  emitSchemaFile?: BuildSchemaOptions["emitSchemaFile"];
  pubSub?: BuildSchemaOptions["pubSub"];
  validate?: BuildSchemaOptions["validate"];
};

export type GraphQLServerOptions = {
  schema?: GraphQLSchema;
  schemaOptions?: SchemaCompileOptions;
  context?: (req: Request) => Promise<Record<string, unknown>> | Record<string, unknown>;
  graphqlEndpoint?: string;
  /**
   * Cross-origin access policy passed to GraphQL Yoga. When omitted, the endpoint sends no CORS
   * headers and answers preflight requests with 405, so browser scripts on other origins cannot
   * read its responses. List the browser origins that need access, for example
   * `{ origin: ["https://app.example.com"], credentials: true }`. `true` reflects every request
   * origin with credentials, which is GraphQL Yoga's own default.
   */
  cors?: boolean | YogaServerOptions<Record<string, unknown>, unknown>["cors"];
  plugins?: YogaServerOptions<Record<string, unknown>, unknown>["plugins"];
  maxBodySizeBytes?: number;
  requestTimeoutMs?: number;
};
