# @croco/billing-core

구독, 체크아웃, 플랜 전환, 통화 계산을 담당하는 빌링 도메인 코어 패키지입니다.

## 설치

```bash
pnpm add @croco/billing-core @croco/idempotency-core
```

## 사용법

### 독립 해지 세션

`CancellationService`는 고객 UI 없이도 사용할 수 있습니다. 앱이 제공하는 `CancellationAuthority`는
app/environment/tenant와 인증된 subject의 구독 소유권을 검증하고, 실제 구독 revision 및 환불 quote를
읽습니다. `admit()`은 구독·quote 변경과 직렬화된 경계에서 고정된 snapshot을 다시 확인한 뒤 명령을
접수해야 합니다. quote 금액은 source가 제공하는 통화의 decimal major unit이며 프레임워크가 계산하지 않습니다.

`BillingCancellationAction`의 `cancel`/`resume`은 기존 `BillingService`의 동일 멱등 명령을 사용합니다.
활성 구독의 유지는 명령 없이 완료되고, 취소 예약된 구독의 유지는 재개 명령이 확인되어야 완료됩니다.
명령 응답을 잃었을 때 `reconcile()`은 기존 command ID를 조회합니다. 취소 예약, 실제 종료, 환불 확인은
서로 다른 receipt이며 기본 action은 환불을 요청하지 않습니다.

표시 기록이 결정 예약·provider 결과 저장·결과 조회와 겹치면, 표시 시각과 마지막 표시 증거만 추가된
revision인지 확인하고 CAS 저장을 한 번 더 시도합니다. 기존 증거와 command ID를 보존하며 provider
명령을 다시 실행하지 않습니다. 예약 전 재시도는 quote 만료를 다시 검사하고, 권한 재검증 실패나
다른 상태 변경·두 번째 CAS 충돌은 기존 오류로 보고합니다. 저장소가 예외를 던져 결과가 불명확한
경우에는 자동 재시도하지 않습니다.

`@croco/billing-drizzle`은 session·policy audit와 기존 billing 저장 계약의 PostgreSQL adapter 및 검토 후
적용하는 migration을 제공합니다. 실제 조합과 고객/운영자 UI는
[cancellation-flow 예제](../../examples/cancellation-flow/README.md)를 따릅니다.
브라우저에서 공유 validator를 사용할 때는 Node 전용 모듈을 포함하지 않는
`@croco/billing-core/cancellation` entrypoint를 사용합니다.

```ts
import type { BillingGateway } from "@croco/billing-core";
import { BillingService, InMemoryBillingStore } from "@croco/billing-core";
import { InMemoryIdempotencyStore } from "@croco/idempotency-core";

const store = new InMemoryBillingStore();
const gateway = {} as BillingGateway;
const billingService = new BillingService({
  store,
  gateway,
  // Local development only. Production adapters must be durable and shared by every instance.
  checkoutIdempotencyStore: new InMemoryIdempotencyStore(),
});

await billingService.createCheckout({
  tenantId: "tenant-123",
  email: "owner@example.com",
  productId: "product-pro",
  successUrl: "https://example.com/success",
  cancelUrl: "https://example.com/cancel",
  idempotencyKey: "checkout-order-123",
});
```

### 명시적 provider capability

`BillingGateway`는 기존 checkout 전용 구현과 source-compatible하게 유지됩니다. 런타임에서 provider를
선택하는 경로는 별도 profile과 구현을 조합해 지원 capability를 검사합니다.

```ts
import {
  defineBillingProvider,
  defineBillingProviderProfile,
  type BillingGateway,
  type UsageBillingGateway,
} from "@croco/billing-core";

const profile = defineBillingProviderProfile({
  providerName: "example",
  capabilities: {
    checkout: { supported: true },
    usage: { supported: true },
  },
});

const provider = defineBillingProvider(profile, {
  checkout: checkoutGateway satisfies BillingGateway,
  usage: usageGateway satisfies UsageBillingGateway,
});

await provider.requireCapability("usage").ingest([
  {
    eventId: "request-123",
    billingAccountId: "account-123",
    meterId: "ai.tokens",
    value: 100,
    occurredAt: new Date(),
    dimensions: { model: "gpt-5" },
  },
]);
```

`UsageBillingGateway.ingest()`는 배치별로 `inserted` 또는 `duplicate` 영수증을 반환합니다. duplicate는
실패나 no-op 성공으로 숨기지 않고 명시적인 성공 acknowledgement입니다. 지원하지 않는 capability를
`requireCapability()`로 요청하면 `billing/provider-capability-unavailable` Problem이 발생합니다.

```ts
import { Money } from "@croco/billing-core";

const monthly = new Money(9900, "USD");
const annual = monthly.multiply(12).subtract(new Money(19800, "USD"));

monthly.toFormattedString("ko-KR");
annual.toString();
```

### Money 반올림

`Money.fromDecimal()`, `multiply()`, `divide()`는 소수 minor unit을 반올림할 때
`MoneyRoundingMode`를 받습니다. 양수와 음수에 같은 방향 규칙을 적용합니다.

- `half_up`: 가장 가까운 minor unit으로 반올림하고, 정확히 절반이면 0에서 멀어지는 방향으로 반올림합니다.
- `down`: 0을 향해 버립니다.
- `up`: 0에서 멀어지는 방향으로 올립니다.

예를 들어 `new Money(1, "USD").divide(-2)`는 기본 `half_up`에서 `-1`이고,
`down`에서는 `0`, `up`에서는 `-1`입니다.

## API 레퍼런스

### 핵심 클래스와 인터페이스

- `BillingService`, 테넌트 기준 구독 조회, 체크아웃 생성, 취소, 재개를 처리합니다.
- `BillingStore`, billing account, subscription, order 저장 계약입니다.
- `BillingGateway`, 외부 결제 제공자 연동 계약입니다.
- `UsageBillingGateway`, 배치 usage 수신과 customer meter state 조회 계약입니다.
- `BillingProvider`, inspectable capability profile과 런타임 구현을 조합하고 지원 capability를 검사합니다.
- `SubscriptionQuantityReconciler`, membership 기반 licensed quantity를 비동기로 수렴시킵니다.
- `InMemoryBillingStore`, 테스트용 인메모리 저장소입니다.
- `InMemoryPlanRegistry`, 게시 후 변경할 수 없는 플랜 버전을 조회하는 인메모리 레지스트리입니다.
- `Money`, 통화 안전 계산용 값 객체입니다.

### 확장 포인트

- `PlanRegistry`, 플랜 버전 게시·과거 조회·provider mapping 해석 계약입니다.
- `PlanTransitionService`, 플랜 전환 미리보기와 적용 인터페이스입니다.
- `ProrationCalculator`, 일할 계산 인터페이스입니다.
- `InvoiceGenerator`, 인보이스 생성 인터페이스입니다.

### 주요 타입

- `BillingAccount`, `Subscription`, `Order`, `Invoice`, `Plan`, `PlanVersionDefinition`
- `CreateCheckoutParams`, `CheckoutResult`
- `UsageBillingEvent`, `UsageBillingEventReceipt`, `CustomerMeterState`
- `SubscriptionQuantitySource`, `LicensedQuantityGateway`, `SubscriptionQuantitySnapshot`
- `CreateBillingCheckoutParams`, `BillingServiceDependencies`
- `PlanTransitionParams`, `ProrationCalculationParams`, `GenerateInvoiceParams`

### 이벤트와 문제 타입

- 이벤트: `OrderPaidEvent`, `PlanChangedEvent`, `SubscriptionActivatedEvent`, `SubscriptionCanceledEvent`, `SubscriptionPastDueEvent`, `SubscriptionRevokedEvent`
- 문제 타입: `BillingAccountNotFoundProblem`, `BillingAccountTenantConflictProblem`,
  `BillingCheckoutCreationProblem`, `BillingCheckoutInProgressProblem`,
  `ProviderCapabilityUnavailableProblem`, `SubscriptionNotFoundProblem`, `InvalidMoneyAmountProblem`

## 구현 포인트

- 외부 결제사는 `BillingGateway`를 구현해 연결합니다.
- 커스텀 `BillingStore.saveOrder()`는 `(billingAccountId, id)`를 기준으로 upsert해야 합니다.
  웹훅 재시도에서 같은 주문을 다시 저장해도 주문 이력이 중복되지 않아야 합니다.
- `BillingService.reconcilePendingLifecycleCommands()`가 전달하는 재시도 기준 시각을
  커스텀 `BillingStore.listPendingLifecycleCommands()`에서 처리해야 합니다. 기준 시각보다 최근에 실패한 명령과
  유효한 이벤트 전달 lease가 있는 명령을 먼저 제외하고, 마지막 갱신 시각이 가장 오래된 명령부터 한도만큼 반환합니다.
  갱신 시각이 같으면 생성 시각으로, 생성 시각도 같으면 명령 키의 유니코드 코드 포인트 순서로 정렬합니다.
  PostgreSQL에서 이 배치 동작을 사용하려면 `@croco/billing-core`와 `@croco/billing-drizzle`을 함께 갱신합니다.
- 체크아웃 호출자는 같은 논리적 구매 의도에 같은 `idempotencyKey`를 재사용해야 합니다. 운영 환경의
  `checkoutIdempotencyStore`는 모든 애플리케이션 인스턴스가 공유하는 durable adapter여야 합니다.
- `BillingGateway.createCheckout()` 구현은 전달된 provider operation key로 같은 checkout session을
  반환해야 합니다. 응답 수신이나 멱등성 저장소 commit 결과가 모호하면
  `BillingGateway.reconcileCheckout()`이 새 session을 만들지 않고 기존 결과만 조회해야 합니다.
- 즉시 취소 시 주문 이력이 없으면 subscription만 정리하며, billing account와 tenant/customer 매핑은 보존합니다.
- billing 상태 변화는 도메인 이벤트로 다른 SaaS 패키지와 연결할 수 있습니다.

## 불변 플랜 버전

```ts
import {
  InMemoryPlanRegistry,
  migrateSubscriptionPlanVersion,
  planVersionRef,
} from "@croco/billing-core";

const registry = new InMemoryPlanRegistry();
const pro2026 = planVersionRef("pro@2026-01");

await registry.publishPlanVersion({
  ref: pro2026,
  planId: "pro",
  versionId: "2026-01",
  effectiveAt: "2026-01-01T00:00:00.000Z",
  name: "Pro",
  amount: 9900,
  currency: "USD",
  interval: "month",
  intervalCount: 1,
  rating: { mode: "provider", provider: "polar" },
  quantityPolicy: {
    minimumQuantity: 1,
    includedSeats: 2,
    seatQuota: 100,
    billableMembershipRoles: ["owner", "admin", "member"],
  },
  providerBindings: [
    {
      provider: "polar",
      productId: "polar-pro-2026",
      priceIds: ["polar-price-2026"],
    },
  ],
});
```

`getPlanAtDate()`는 익명 가격 값이 아니라 `ref`가 포함된 게시 버전을 반환합니다. 같은 참조,
같은 plan family의 version/effective time, 또는 같은 provider product/price mapping은 다시
게시할 수 없습니다.

기존 저장소 레코드는 최신 버전을 자동 선택하지 않습니다. 배포 전에 각 레코드의 기존 provider
product/price 또는 배포 이력을 사용해 정확한 `PlanVersionRef`를 정하고,
`migrateSubscriptionPlanVersion(legacySubscription, explicitRef, registry)`로 plan family 일치 여부를
검증한 뒤 `planVersionRef` 컬럼을 `NOT NULL`로 전환해야 합니다.

## 플랜 버전 릴리스

`PlanReleaseService`는 편집 가능한 draft와 불변 published 버전을 분리합니다. 모든 draft 변경과 상태
전환은 `expectedRevision`을 요구하며, `draft → in_review → scheduled|published` 흐름 외의 전환은 안정적인
Problem으로 거절됩니다. 검토자는 `PlanReleaseValidator`를 통해 이미 생성된 ContractGraph 검증 snapshot을
전달합니다. billing-core는 이 evidence를 다시 계산하지 않으며, review snapshot과 게시 command에 그대로
고정합니다. evidence의 `definitionFingerprint`와 `draftRevision`은 현재 draft와 일치해야 하므로 같은 ref의
이전 ContractGraph snapshot을 재사용할 수 없습니다.

```ts
import {
  DeterministicPlanReleaseImpactAnalyzer,
  InMemoryPlanRegistry,
  InMemoryPlanReleaseStore,
  PlanReleaseService,
} from "@croco/billing-core";

const releases = new PlanReleaseService({
  store: new InMemoryPlanReleaseStore(),
  planRegistry: new InMemoryPlanRegistry(),
  validator: contractGraphValidationAdapter,
  impactAnalyzer: new DeterministicPlanReleaseImpactAnalyzer(),
  eventPublisher,
});

const draft = await releases.createDraft({
  definition: pro2027,
  actor: { id: "operator-123" },
  reason: "2027 pricing review",
});

const review = await releases.submitReview({
  ref: draft.ref,
  expectedRevision: draft.revision,
  actor: { id: "reviewer-456" },
  reason: "contract evidence accepted",
  audience: "new_subscriptions",
});

await releases.publishNow({
  ref: review.ref,
  expectedRevision: review.revision,
  actor: { id: "reviewer-456" },
  reason: "approved for publication",
  idempotencyKey: "publish:pro@2027-01",
});
```

검토 evidence에는 recurring price, seat price/inclusion, usage tier, entitlement, quota, trial, provider binding,
effective date의 정규화된 semantic diff가 포함됩니다. impact preview는 계산된 사실,
provider-preflight 사실, 추정치를 서로 다른 배열로 유지하고 new subscription, grandfathered subscription,
명시적 migration cohort를 구분합니다. 같은 publish command를 재시도하면 기존 publication evidence를
반환하며, 다른 command가 같은 draft를 동시에 게시하려 하면 하나만 성공합니다.

게시는 먼저 durable `publicationIntent`를 CAS로 예약한 뒤 registry write를 수행합니다. registry write 뒤
release store가 일시적으로 실패해도 같은 command가 intent와 이미 게시된 불변 definition을 대조해
publication evidence를 복구합니다. 종료 시점이 없는 기존 published version은 다음 version의
`effectiveAt`에서 암시적으로 닫히므로, 기존 version을 수정하지 않고 successor를 게시할 수 있습니다.
Registry가 deterministic validation/conflict Problem을 반환하면 intent는 audit failure로 전환되어 draft가
복구됩니다. 결과가 불명확한 registry failure는 intent를 유지합니다. `cancelPublish()`는 같은 release의
publish가 끝날 때까지 기다린 뒤 authoritative `getPlanVersion()`으로 부재를 확인한 경우만 intent를
해제합니다. 버전이 있으면 `PlanVersionAlreadyPublishedProblem`, 조회가 실패하면 그 오류를 반환하며
intent를 보존합니다. 이 경우 원래 publish command를 재시도해 publication evidence를 복구합니다.
registry adapter는 완료된 게시를 누락하는 replica/cache를 조회에 사용하면 안 되며, publish Promise가
settle된 뒤 추적되지 않은 write를 계속 실행하면 안 됩니다. 이런 결과 확정 보장이 없는 원격 adapter는
먼저 provider의 operation-status/fencing 경계에서 결과를 확정해야 합니다.

`InMemoryPlanReleaseStore`는 테스트와 로컬 composition용입니다. 운영 adapter는 revision CAS, 동일 plan
family의 effective-period 제약, transition과 event outbox append를 하나의 원자적 저장으로 구현해야 하며,
transition history, publication intent/evidence, pending event를 audit record로 보존해야 합니다.
`withPublicationLock(ref, operation)`은 모든 service instance/worker 사이에서 해당 ref의 callback을
직렬화하고, 성공·실패 모두에서 잠금을 해제해야 합니다. 프로세스 내부 mutex는 운영용 분산 잠금을
대체하지 않습니다. lease를 잃은 worker는 다음 callback이 registry에 쓰기 전에 fencing되어야 합니다.
기존 custom store는 이 메서드를 구현해야 합니다. callback은 잠금을 재진입하지 않습니다. event delivery는
잠금 해제 후 실행됩니다. `InMemoryPlanReleaseStore`의 잠금은 같은 store instance에서만 유효합니다. 상태 변경은
결정적인 event ID를 가진 `PlanReleaseTransitionedEvent`를 outbox에 먼저 기록하며,
`deliverPendingEvents()`로 실패한 delivery를 재시도할 수 있습니다. `PlanReleaseEventPublisher` 구현은 동시
worker와 retry가 같은 event ID를 전달해도 한 번만 적용하는 `publishIdempotently()` 계약을 지켜야 합니다.

## Licensed subscription quantity reconciliation

`BILLING_GATEWAY_TOKEN`은 application plugin이 선택한 `BillingGateway` 구현을 등록하고 교체할 때 사용하는
안정적인 typed composition slot입니다.

플랜 버전은 `quantityPolicy`로 최소 provider quantity, 포함 좌석, entitlement 좌석 한도,
billable membership role을 함께 고정합니다. 애플리케이션 composition root는 membership 상태를 읽는
`SubscriptionQuantitySource`를 구현하고 provider가 명시적으로 노출한
`licensed-quantity` capability를 reconciler에 전달합니다.

```ts
const reconciler = new SubscriptionQuantityReconciler({
  source: membershipSeatQuantitySource,
  gateway: billingProvider.require("licensed-quantity"),
  store: reconciliationStore,
  planRegistry,
  eventPublisher,
  repairSource: subscriptionInventory,
});

await reconciler.createIntent({
  tenantId,
  subscriptionId,
  externalSubscriptionId,
  planVersionRef,
  reason: "membership.changed",
});

// 별도 worker 또는 scheduler에서 실행
await reconciler.repair(100);
```

멤버십 요청 경로에서 provider를 호출하지 않습니다. membership commit 후 이벤트 handler가 intent를
생성하고, 별도 worker의 `repair(limit)`가 bounded subscription inventory scan으로 최초 intent가
없는 누락 전달과 retryable failure를 다시 수렴시켜야 합니다. 영속 store adapter는 source
version과 revision을 원자적으로 비교해야 하며,
`LicensedQuantityGateway.setQuantity()`는 같은 provider operation identity를 duplicate success로,
더 오래된 source version을 side effect 없는 `stale` 결과로 처리해야 합니다. 하나의 안정적인
reconciliation identity 아래에서 응답 유실 재시도는 operation identity를 재사용하고, 이후 새로
관측한 provider drift 복구는 새 operation identity를 사용합니다.

### 주문 시점의 정기 결제 가격 근거

`Order.subscription`과 `OrderPaidEvent` 생성자의 여섯 번째 인자는 결제 당시의
`{ externalSubscriptionId, planVersionRef }`를 보존합니다. `planVersionRef`는 불변 플랜 버전을
가리킵니다. 이벤트를 발행하기 전에 이 근거를 저장하고, `DefaultEventSerializer`로 가격 근거와
이벤트 identity를 함께 직렬화·복원합니다. 할인·세금·일회성 금액이 포함될 수 있는 주문 합계는 MRR이 아닙니다.

`metrics-billing`은 `subscription_create`와 `subscription_reactivation`에 이 근거를 요구합니다.
근거가 없는 기존 이벤트는 `metrics-billing/metric-dropped`와
`reason: order_price_evidence_missing`으로 실패하며 현재 구독을 대신 조회하지 않습니다.
원래 주문의 신뢰할 수 있는 과거 기록에서 구독과 플랜 버전을 복구해 근거를 보완하고,
기존 이벤트 ID와 timestamp를 유지해 재전달합니다. 참조한 플랜 버전이 없으면
`reason: plan_not_found`로 실패하므로 해당 불변 버전을 복구한 뒤 재전달합니다.
기존 movement 중복 방지 identity는 유지됩니다.
