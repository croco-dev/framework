---
editUrl: false
next: false
prev: false
title: "TaskExecutionOptions"
---

> **TaskExecutionOptions** = `object`

Runtime options for a single task execution.

## Properties

### idempotencyKey?

> `optional` **idempotencyKey?**: `string`

Optional execution-level idempotency key for deduplicating this task run.

---

### metadata?

> `optional` **metadata?**: `Record`\<`string`, `unknown`\>

Optional execution metadata for inspection and operations views.

---

### onCompleted?

> `optional` **onCompleted?**: (`outcome`) => `void`

Observe whether this call completed the task or returned its stored completion.

#### Parameters

##### outcome

`"processed"` \| `"replayed"`

#### Returns

`void`

---

### parentId?

> `optional` **parentId?**: `string`

Optional parent execution ID when this task is part of a workflow or batch.
