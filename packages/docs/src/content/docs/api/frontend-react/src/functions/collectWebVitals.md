---
editUrl: false
next: false
prev: false
title: "collectWebVitals"
---

> **collectWebVitals**(`options`): \{ `flush`: () => `Promise`\<`void`\>; `status`: () => `object`; `stop`: () => `void`; \} \| `null`

Call with the standard web-vitals callbacks once at document startup, after consent.

## Parameters

### options

#### collectBrowserTimings?

`boolean`

#### document

`Document`

#### documentId

`string`

#### enabled

() => `boolean`

#### maxAttempts

`number`

#### maxBuffer

`number`

#### pageTemplateForURL?

(`navigationURL`) => `string` \| `undefined`

Map a soft navigation or restored document's original URL to an approved page template.

#### register

(`callback`) => `void`

#### send

(`rows`, `signal`, `coverage`) => `Promise`\<`Delivery`\>

Use a keepalive transport and honor the signal. A final batch can overlap an earlier send.

#### sendTimeoutMs?

`number`

## Returns

\{ `flush`: () => `Promise`\<`void`\>; `status`: () => `object`; `stop`: () => `void`; \} \| `null`
