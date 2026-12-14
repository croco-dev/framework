---
editUrl: false
next: false
prev: false
title: "ExecutionIdempotencyLookupManager"
---

Optional idempotency lookup capability for execution managers.

## Methods

### findMatching()

> **findMatching**(`params`): `Promise`\<[`Execution`](/api/execution-core/src/interfaces/execution/) \| `null`\>

Find an existing execution without creating one. A key reused with a different type or
payload fails with the same idempotency conflict as create().

#### Parameters

##### params

`Pick`\<[`CreateExecutionParams`](/api/execution-core/src/interfaces/createexecutionparams/), `"type"` \| `"payload"`\> & `object`

#### Returns

`Promise`\<[`Execution`](/api/execution-core/src/interfaces/execution/) \| `null`\>
