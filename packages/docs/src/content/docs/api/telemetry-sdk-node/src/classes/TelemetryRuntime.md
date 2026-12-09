---
editUrl: false
next: false
prev: false
title: "TelemetryRuntime"
---

## Methods

### forceFlush()

> **forceFlush**(`timeoutMillis?`): `Promise`\<[`ForceFlushResult`](/api/telemetry-sdk-node/src/type-aliases/forceflushresult/)\>

#### Parameters

##### timeoutMillis?

`number` = `30_000`

#### Returns

`Promise`\<[`ForceFlushResult`](/api/telemetry-sdk-node/src/type-aliases/forceflushresult/)\>

---

### getConfig()

> **getConfig**(): [`TelemetryConfig`](/api/telemetry-sdk-node/src/type-aliases/telemetryconfig/) \| `null`

#### Returns

[`TelemetryConfig`](/api/telemetry-sdk-node/src/type-aliases/telemetryconfig/) \| `null`

---

### getEnabledAutoInstrumentationModules()

> **getEnabledAutoInstrumentationModules**(): `string`[]

#### Returns

`string`[]

---

### getLifecycleSkipReason()

> **getLifecycleSkipReason**(): [`TelemetryLifecycleSkipReason`](/api/telemetry-sdk-node/src/type-aliases/telemetrylifecycleskipreason/) \| `null`

#### Returns

[`TelemetryLifecycleSkipReason`](/api/telemetry-sdk-node/src/type-aliases/telemetrylifecycleskipreason/) \| `null`

---

### init()

> **init**(`config`): `Promise`\<`void`\>

#### Parameters

##### config

[`TelemetryConfig`](/api/telemetry-sdk-node/src/type-aliases/telemetryconfig/)

#### Returns

`Promise`\<`void`\>

---

### isEnabled()

> **isEnabled**(): `boolean`

#### Returns

`boolean`

---

### isInitialized()

> **isInitialized**(): `boolean`

#### Returns

`boolean`

---

### shutdown()

> **shutdown**(`timeoutMillis?`): `Promise`\<[`ShutdownResult`](/api/telemetry-sdk-node/src/type-aliases/shutdownresult/)\>

#### Parameters

##### timeoutMillis?

`number`

#### Returns

`Promise`\<[`ShutdownResult`](/api/telemetry-sdk-node/src/type-aliases/shutdownresult/)\>

---

### getInstance()

> `static` **getInstance**(): `TelemetryRuntime`

#### Returns

`TelemetryRuntime`

---

### reset()

> `static` **reset**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>
