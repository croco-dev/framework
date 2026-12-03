---
editUrl: false
next: false
prev: false
title: "OperationDriver"
---

## Type Parameters

### Condition

`Condition` = `unknown`

## Properties

### modes

> `readonly` **modes**: readonly [`OperationMode`](/api/migration-runner/src/type-aliases/operationmode/)[]

## Methods

### applyOrReconcile()

> **applyOrReconcile**(`planId`, `operation`, `signal?`): `Promise`\<[`OperationReceipt`](/api/migration-runner/src/type-aliases/operationreceipt/)\>

#### Parameters

##### planId

`string`

##### operation

[`MigrationOperation`](/api/migration-runner/src/type-aliases/migrationoperation/)\<`Condition`\>

##### signal?

`AbortSignal`

#### Returns

`Promise`\<[`OperationReceipt`](/api/migration-runner/src/type-aliases/operationreceipt/)\>
