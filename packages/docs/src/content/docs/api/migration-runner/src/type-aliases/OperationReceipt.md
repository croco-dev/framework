---
editUrl: false
next: false
prev: false
title: "OperationReceipt"
---

> **OperationReceipt** = `object` & \{ `state`: `"verified"`; `verifiedAt`: `string`; \} \| \{ `reason?`: `string`; `state`: `"planned"` \| `"submitted"` \| `"failed"` \| `"indeterminate"`; \}

Every receipt carries the plan ID, operation ID, expected artifact hash, and attempt number.

## Type Declaration

### attempt

> `readonly` **attempt**: `number`

### expectedHash

> `readonly` **expectedHash**: `string`

### operationId

> `readonly` **operationId**: `string`

### planId

> `readonly` **planId**: `string`

### providerRef?

> `readonly` `optional` **providerRef?**: `string`
