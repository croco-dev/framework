---
editUrl: false
next: false
prev: false
title: "createRuntimeAwareRateLimitClientIdentityPolicy"
---

> **createRuntimeAwareRateLimitClientIdentityPolicy**(`options?`): [`RateLimitClientIdentityPolicy`](/api/transports-http/src/type-aliases/ratelimitclientidentitypolicy/)

HTTP 요청에 레이트 리밋 정책을 적용하는 미들웨어 팩토리입니다.

## Parameters

### options?

#### trustedProxyHeaders?

readonly [`TrustedRateLimitProxyHeader`](/api/transports-http/src/type-aliases/trustedratelimitproxyheader/)[]

#### trustedProxyHops?

`number`

Number of trusted proxies that append to `x-forwarded-for`. The client address is the entry this many
positions from the right; entries further left are client-supplied and ignored. Defaults to `1`
(a single load balancer or reverse proxy). Use `2` behind a CDN in front of a load balancer.

## Returns

[`RateLimitClientIdentityPolicy`](/api/transports-http/src/type-aliases/ratelimitclientidentitypolicy/)
