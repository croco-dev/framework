---
editUrl: false
next: false
prev: false
title: "DeferredRegionDefinition"
---

> **DeferredRegionDefinition**\<`Value`\> = `object`

Deferred (non-critical) region declared by a page route.
Regions render behind a Suspense boundary after the critical shell flushes.
Loaders run with the request AbortSignal so client disconnect, region
timeout, or overall deadline cancels upstream work.

## Type Parameters

### Value

`Value` = `unknown`

## Properties

### id

> `readonly` **id**: `string`

---

### loader

> `readonly` **loader**: [`DeferredRegionLoader`](/api/meta-vite/src/type-aliases/deferredregionloader/)\<`Value`\>

---

### timeoutMs?

> `readonly` `optional` **timeoutMs?**: `number`

Per-region timeout in milliseconds. Defaults to the render deadline.
