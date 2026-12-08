---
editUrl: false
next: false
prev: false
title: "summarizePagePerformance"
---

> **summarizePagePerformance**(`rows`, `groupBy`): readonly `Readonly`\<\{ `count`: `number`; `group`: `Partial`\<`Record`\<[`PagePerformanceDimension`](/api/metrics-core/src/type-aliases/pageperformancedimension/), `string`\>\>; `libraryVersion`: `string`; `max`: `number`; `method`: `"linear-interpolation-v1"`; `min`: `number`; `name`: `"CLS"` \| `"FCP"` \| `"INP"` \| `"LCP"` \| `"TTFB"` \| `"Navigation load"` \| `"Resource max"`; `p50`: `number`; `p75`: `number`; `population`: `"soft-navigation"` \| `"document"`; `samplingPolicy`: `string`; `unit`: `"ms"` \| `"score"`; \}\>[]

A standalone oracle for validated observations from a single trusted scope.

## Parameters

### rows

readonly [`PagePerformanceSample`](/api/metrics-core/src/type-aliases/pageperformancesample/)[]

### groupBy

readonly (`"pageTemplate"` \| `"device"` \| `"navigationType"` \| `"deployRef"`)[]

## Returns

readonly `Readonly`\<\{ `count`: `number`; `group`: `Partial`\<`Record`\<[`PagePerformanceDimension`](/api/metrics-core/src/type-aliases/pageperformancedimension/), `string`\>\>; `libraryVersion`: `string`; `max`: `number`; `method`: `"linear-interpolation-v1"`; `min`: `number`; `name`: `"CLS"` \| `"FCP"` \| `"INP"` \| `"LCP"` \| `"TTFB"` \| `"Navigation load"` \| `"Resource max"`; `p50`: `number`; `p75`: `number`; `population`: `"soft-navigation"` \| `"document"`; `samplingPolicy`: `string`; `unit`: `"ms"` \| `"score"`; \}\>[]
