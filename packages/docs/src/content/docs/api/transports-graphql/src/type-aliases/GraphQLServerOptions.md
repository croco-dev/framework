---
editUrl: false
next: false
prev: false
title: "GraphQLServerOptions"
---

> **GraphQLServerOptions** = `object`

GraphQL server and schema compilation option types.

## Properties

### context?

> `optional` **context?**: (`req`) => `Promise`\<`Record`\<`string`, `unknown`\>\> \| `Record`\<`string`, `unknown`\>

#### Parameters

##### req

`Request`

#### Returns

`Promise`\<`Record`\<`string`, `unknown`\>\> \| `Record`\<`string`, `unknown`\>

---

### cors?

> `optional` **cors?**: `boolean` \| `YogaServerOptions`\<`Record`\<`string`, `unknown`\>, `unknown`\>\[`"cors"`\]

Cross-origin access policy passed to GraphQL Yoga. When omitted, the endpoint sends no CORS
headers and answers preflight requests with 405, so browser scripts on other origins cannot
read its responses. List the browser origins that need access, for example
`{ origin: ["https://app.example.com"], credentials: true }`. `true` reflects every request
origin with credentials, which is GraphQL Yoga's own default.

---

### graphqlEndpoint?

> `optional` **graphqlEndpoint?**: `string`

---

### maxBodySizeBytes?

> `optional` **maxBodySizeBytes?**: `number`

---

### plugins?

> `optional` **plugins?**: `YogaServerOptions`\<`Record`\<`string`, `unknown`\>, `unknown`\>\[`"plugins"`\]

---

### requestTimeoutMs?

> `optional` **requestTimeoutMs?**: `number`

---

### schema?

> `optional` **schema?**: `GraphQLSchema`

---

### schemaOptions?

> `optional` **schemaOptions?**: [`SchemaCompileOptions`](/api/transports-graphql/src/type-aliases/schemacompileoptions/)
