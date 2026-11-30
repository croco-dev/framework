---
"@croco/transports-graphql": minor
---

**Breaking:** `GraphQLServer` and `createGraphQLFetchHandler` no longer grant cross-origin browser access when `cors` is omitted. Previously an unset `cors` used GraphQL Yoga's default, which echoed any request `Origin` in `Access-Control-Allow-Origin` with `Access-Control-Allow-Credentials: true`, so a page on any website could send credentialed GraphQL requests and read the responses. Now an unset `cors` sends no CORS headers, and every `OPTIONS` request to the endpoint receives 405 instead of 204. Requests without an `Origin` header, same-origin pages, GraphiQL and the landing page on the Node server are unchanged. An explicit `cors` value (`true`, an options object or a factory) behaves exactly as before.

If a browser client on another origin calls the endpoint, list that origin explicitly:

```ts
// Before: any origin could read responses with credentials
createGraphQLFetchHandler({ schema });

// After
createGraphQLFetchHandler({
  schema,
  cors: { origin: ["https://app.example.com"], credentials: true },
});
```

`GraphQLServer` takes the same option. `cors: true` restores the previous reflect-any-origin behavior; limit it to public endpoints that do not rely on cookies or other ambient credentials.
