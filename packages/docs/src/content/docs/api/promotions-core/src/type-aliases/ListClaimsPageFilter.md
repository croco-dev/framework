---
editUrl: false
next: false
prev: false
title: "ListClaimsPageFilter"
---

> **ListClaimsPageFilter** = [`ListClaimsFilter`](/api/promotions-core/src/type-aliases/listclaimsfilter/) & `object`

Order by creation time, then claim ID in Unicode code point order.

## Type Declaration

### after?

> `readonly` `optional` **after?**: `Pick`\<[`OfferClaim`](/api/promotions-core/src/type-aliases/offerclaim/), `"createdAt"` \| `"id"`\>

Exclude this position and all earlier claims.
