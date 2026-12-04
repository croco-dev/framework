---
editUrl: false
next: false
prev: false
title: "MigrationOperation"
---

> **MigrationOperation**\<`Condition`\> = `object`

## Type Parameters

### Condition

`Condition` = `unknown`

## Properties

### artifactHash

> `readonly` **artifactHash**: `string`

---

### dependencies

> `readonly` **dependencies**: readonly `string`[]

---

### id

> `readonly` **id**: `string`

---

### mode

> `readonly` **mode**: [`OperationMode`](/api/migration-runner/src/type-aliases/operationmode/)

---

### owner

> `readonly` **owner**: `string`

---

### postconditions

> `readonly` **postconditions**: `Condition`

---

### preconditions

> `readonly` **preconditions**: `Condition`

---

### recovery

> `readonly` **recovery**: `"rollback"` \| `"forward-fix"` \| `"manual-reconcile"`

---

### target

> `readonly` **target**: `string`
