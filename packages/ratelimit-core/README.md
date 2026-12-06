# @croco/ratelimit-core

고정 윈도우, 슬라이딩 윈도우, 토큰 버킷 알고리즘을 제공하는 레이트 리밋 코어 패키지입니다.

## 설치

```bash
pnpm add @croco/ratelimit-core
```

## 사용법

```ts
import {
  RateLimiter,
  SlidingWindowInMemoryStore,
  createSlidingWindowPolicy,
} from "@croco/ratelimit-core";

const store = new SlidingWindowInMemoryStore();
const rateLimiter = new RateLimiter(store, (context) => String(context.get("userId")));

const result = await rateLimiter.check(context, createSlidingWindowPolicy("api", 100, 60_000));
```

```ts
import { RateLimit } from "@croco/ratelimit-core";

class ApiController {
  @RateLimit({ limit: 20, window: "1m", algorithm: "sliding" })
  async list(): Promise<void> {}
}
```

`policy`를 생략하면 정책명은 `${methodName}-default`입니다. 서로 다른 클래스에서 같은 메서드 이름을
사용한다면 각 핸들러에 고유한 `policy`를 지정하세요. 이름이 다른 클래스가 같은 기본 정책명을 선언하면
모듈 로드 시 `ratelimit-core/duplicate-default-policy` Problem이 발생합니다. 여러 핸들러가 하나의
bucket을 공유하려면 같은 `policy` 이름을 명시하세요. 이름까지 같은 서로 다른 클래스는 재평가와
구분할 수 없어 이 충돌 검사에서 제외됩니다.

`@RateLimit`의 `user`/`apiKey` key segment는 앞서 실행된 인증 가드가 요청 객체에 기록한
`user`/`principal` 또는 `apiKey`/`principal`을 사용합니다. API key segment에는 주체 객체가 아닌
`keyId`(없으면 `id`) 문자열을 사용합니다. 인증 주체가 없으면 기존 context 변수 값을 사용하며,
값이 없는 요청은 `null` segment로 기록됩니다.

세 in-memory 저장소는 같은 인스턴스의 같은 키에 대한 check·refund·reset·prune을 호출 순서대로
처리합니다. 서로 다른 키는 독립적으로 진행합니다. 환급 영수증은 한 번만 소비되며 reset 이전
영수증으로 새 quota를 되돌릴 수 없습니다. 이 보장은 프로세스·Worker isolate·Lambda 인스턴스 사이에
공유되지 않습니다. 여러 인스턴스의 공통 한도에는 원자적 연산을 제공하는 외부 저장소가 필요합니다.

`increment()`·`getCount()`·`expire()`는 같은 키의 요청 허용량과 분리된 counter를 사용합니다.
counter의 증감·만료는 허용량과 유효한 환급 영수증을 바꾸지 않으며, check·refund·윈도우 교체도
counter 값과 TTL을 바꾸지 않습니다. `reset(key)`는 해당 키의 counter, 요청 허용량과 영수증을 모두
초기화합니다. `getCount()`는 요청 허용 횟수를 조회하는 API가 아닙니다.

## API 레퍼런스

### 핵심 클래스

- `RateLimiter`, 정책 평가와 저장소 오류 처리까지 담당하는 핵심 서비스입니다.
- `RateLimiter#refund`, `RateLimiter#refundWithKey`, 성공한 체크가 최종적으로 quota를 소비하지 않아야 할 때 해당 체크의 `refundReceipt`로 되돌립니다.
- `RateLimitGuard`, 라우트 메타데이터를 읽어 요청을 차단합니다.
- `RateLimitKeyBuilder`, tenant, user, ip, route 조합으로 키를 생성합니다.

`RateLimitKeyBuilder`는 정책과 각 세그먼트의 이름/값을 구조화한 `rl2:` 키를 생성합니다. 구분자를 포함한
정책명, route, IPv6, Unicode 식별자도 서로 다른 bucket을 유지하며, 빈 문자열과 누락 값도 구분합니다.

### 저장된 rate-limit 키 마이그레이션

이전 `rl:<policy>:<value...>` 키는 세그먼트 경계가 모호하고 `rl2:` namespace를 생성할 수 없으므로 새 코드에서
읽거나 변환하지 않습니다. quota 중복 소비 없이 전환하려면 먼저 구버전으로 향하는 rate-limited 트래픽을
drain하고 모든 구버전 인스턴스를 중지한 뒤, 가장 긴 configured window와 store TTL 중 더 긴 기간 동안
rate-limited 트래픽을 중단하세요. 그 기간이 지나 기존 limiter state가 만료된 것을 확인한 후 `rl2:` 버전을
배포하고 트래픽을 재개합니다. 기존 키는 만료시키거나 운영 정책에 따라 제거할 수 있습니다.

구버전과 신버전 인스턴스를 함께 운영하거나 만료 대기 없이 전환하면 두 namespace가 각각 quota를 부여합니다.
가용성을 위해 이 방식을 선택할 경우 일시적인 quota 증가를 명시적으로 승인하고 모니터링해야 하며, 보안 보존
마이그레이션으로 간주해서는 안 됩니다.

사용자 정의 key builder는 이 변경의 영향을 받지 않습니다. 사용자 정의 키도 자체 version namespace와
충돌 없는 구조화 인코딩을 사용해야 합니다.

### 저장소 구현체

- `FixedWindowInMemoryStore`, `SlidingWindowInMemoryStore`, `TokenBucketInMemoryStore`
- `RateLimitStore`, `DistributedRateLimitStore`, `FixedWindowStore`, `SlidingWindowStore`, `TokenBucketStore`

### 정책과 미들웨어

- `createFixedWindowPolicy`, `createSlidingWindowPolicy`, `createTokenBucketPolicy`
- `createRateLimitMiddleware`, HTTP 미들웨어 생성 헬퍼입니다.
- `@RateLimit`, fixed/sliding window 메서드 데코레이터 기반 보호 기능입니다. Token bucket은
  `createTokenBucketPolicy`와 `RateLimiter`를 사용해 완전한 정책을 전달합니다.

`RateLimitPolicy`의 명시적 `algorithm`은 해당 알고리즘의 전체 필드를 요구합니다. 기존처럼 `algorithm`을
생략한 `{ name, limit, windowMs }` 입력은 `LegacyFixedWindowPolicy`로 유지되지만, 명시적 discriminator와
섞을 수 없습니다. `RateLimitAlgorithm` 변수로 정책을 동적으로 만들 때는 먼저 `switch`로 알고리즘을
좁힌 뒤 각 분기에서 완전한 `FixedWindowPolicy`, `SlidingWindowPolicy`, `TokenBucketPolicy`를 생성하세요.

### 주요 타입과 문제 타입

- `RateLimitPolicy`, `LegacyFixedWindowPolicy`, `RateLimitResult`, `RateLimitRefundReceipt`, `RateLimitRefundResult`, `RateLimitStats`, `RateLimitAlgorithm`
- `RateLimitDecoratorOptions`, `RateLimitMetadata`, `RateLimitHeaders`, `HttpContext`
- 문제 타입: `RateLimitExceededProblem`, `RateLimitWindowProblem`, `RateLimitKeyBuilderProblem`, `RateLimitDuplicateDefaultPolicyProblem`
- refund 미지원 저장소 문제 타입: `RateLimitRefundUnsupportedProblem`

## 구현 포인트

- 분산 저장소가 필요하면 `RateLimitStore` 계층을 상속해 Redis, Upstash 등으로 확장합니다.
- outcome 기반 HTTP skip처럼 성공한 체크를 되돌려야 하는 어댑터는 `RateLimitResult.refundReceipt`를 `refund()`에 넘겨 quota와 통계를 함께 복구합니다.
- refund는 receipt 기준으로 idempotent하게 동작합니다. 이미 환불됐거나 저장소에 남아 있지 않은 receipt는 quota를 변경하지 않습니다.
- `RateLimiter`의 `failOpen` 옵션으로 직접 호출의 저장소 장애 허용 전략을 선택할 수 있습니다. HTTP
  `createRateLimitMiddleware`는 자신의 `failOpen` 정책을 각 limiter 체크에 명시적으로 전달하므로, limiter 생성자 기본값과
  달라도 미들웨어 정책이 저장소 장애 결과를 결정합니다.
- 저장소 장애 시 `resetAtMs`는 장애를 관측한 시각을 기준으로 계산한 추정값입니다. fixed/sliding/legacy 정책은 `windowMs`, token-bucket 정책은 다음 토큰 보충 간격(`refillIntervalMs / refillRate`)을 사용하며, 사용할 수 없는 저장소의 정확한 경계를 의미하지 않습니다.
- `getStats()`는 저장소 통계 조회가 실패하면 `degraded: true`와 직렬화 가능한 `error` 메타데이터를 함께 반환합니다.
- 윈도우 문자열은 `1s`, `1m`, `1h`, `1d` 형식을 사용합니다.
- 정책과 저장소의 알고리즘이 다르면 설정 오류가 발생하며 `failOpen: true`에서도 요청을 허용하지 않습니다.
  `algorithm`을 생략한 기존 정책은 고정 윈도우 저장소에서 사용할 수 있습니다.

### 정책 숫자 검증

`validateRateLimitPolicy()`는 factory, RateLimiter의 check/refund, 알고리즘별 store에서
계산·저장소 접근 전에 공통으로 사용됩니다. `limit`, `capacity`, `windowMs`, `refillIntervalMs`는
양의 안전 정수여야 합니다. `refillRate`는 `Number.MAX_SAFE_INTEGER` 이하의 유한한 양수이며
`0.5`처럼 소수 보충률도 허용합니다. 버킷 전체 보충 시간
`capacity * refillIntervalMs / refillRate`도 유한한 양수이며 `Number.MAX_SAFE_INTEGER` 이하여야 합니다.

잘못된 정책은 `RateLimitPolicyProblem` (`ratelimit/invalid-policy`)으로 실패합니다.
이 설정 오류는 `failOpen`의 저장소 장애 fallback으로 처리하지 않습니다. 유효한 정책에서 발생한
저장소 장애의 기존 fallback 동작은 유지됩니다. `parseWindowMs()`도 안전 정수 범위를 벗어난
밀리초 변환을 `RateLimitWindowProblem`으로 거부합니다.

기본 pruning scheduler는 기존과 같이 활성 interval의 NaN, Infinity 및 native timer 최대 지연 초과를
거부하고, 0 이하이면 pruning을 끕니다. 사용자 scheduler가 받은 interval의 의미는 변경하지 않습니다.
