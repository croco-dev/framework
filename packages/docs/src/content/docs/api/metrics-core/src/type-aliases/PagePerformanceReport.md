---
editUrl: false
next: false
prev: false
title: "PagePerformanceReport"
---

> **PagePerformanceReport** = `Readonly`\<\{ `availability`: `"exact"` \| `"exact-method-unavailable"`; `coverage`: [`PagePerformanceCoverage`](/api/metrics-core/src/type-aliases/pageperformancecoverage/); `distributions`: readonly [`PagePerformanceDistribution`](/api/metrics-core/src/type-aliases/pageperformancedistribution/)[]; `missing`: readonly `Readonly`\<\{ `count`: `0`; `group`: [`PagePerformanceDistribution`](/api/metrics-core/src/type-aliases/pageperformancedistribution/)\[`"group"`\]; `libraryVersion`: `string` \| `null`; `name`: [`PagePerformanceMetric`](/api/metrics-core/src/type-aliases/pageperformancemetric/); `p75`: `null`; `population`: [`PagePerformanceDistribution`](/api/metrics-core/src/type-aliases/pageperformancedistribution/)\[`"population"`\] \| `null`; `reason`: `"no-observed-samples"`; `samplingPolicy`: `string` \| `null`; \}\>[]; \}\>
