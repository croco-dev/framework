# 🐊 Croco — Product Growth Framework

Croco는 coding agent와 함께 TypeScript 제품을 만드는 팀이 인프라 조립보다 **제품 가치와 성장 로직**에
집중하게 하는 베타 프레임워크입니다. 저수준 API와 그 위의 실행 가능한 계약·정책·운영 UI·관측 경계를
함께 제공하고, 렌더링과 프로토콜을 제품 실행 경로에 연결하는 것을 지향합니다.

## 세 인프라 검토 대상

Kubernetes(Node Host), AWS Lambda, Cloudflare(Workers 또는 명시적인 Node Containers)는 새 공개 기능의
일급 **검토 대상**입니다. 이는 개발 목표이자 검토 정책이며, 모든 패키지에 세 구현이 있거나 운영 환경에서
검증됐다는 뜻은 아닙니다. [생성된 extension matrix](packages/docs/src/content/docs/en/reference/extension-matrix.md)는
현재 runtime 선언과 certification을 구분합니다. [변경별 인프라 검토](docs/contributing/infrastructure-review.md)는
지원·조건부·미지원·미검증·해당 없음 판단과 실행 근거의 한계를 기록합니다.

## 제품 약속

Croco가 겨냥하는 제품 루프는 다음과 같습니다.

**검색 유입 → 빠르고 개인화된 경험 → 가치 행동 → 개입·실험 → 측정·학습**

이는 성장률이나 경쟁사 대비 성능을 이미 증명했다는 뜻이 아닙니다. Croco는 각 단계의 의도, 실행, 실패,
관측 결과를 코드와 검증 산출물로 연결하는 것을 제품 방향으로 삼습니다.

### 사람, coding agent, Croco의 역할

| 주체         | 소유하는 판단                                                                             |
| ------------ | ----------------------------------------------------------------------------------------- |
| 사람         | 어떤 가치를 누구에게 제공할지, 어떤 지표와 기준으로 성공·실패를 판단할지 정합니다.        |
| coding agent | 코드, 계약, 테스트, 운영 근거를 찾고 제품 의도와 실행 경로를 연결합니다.                  |
| Croco        | 제품 의도를 실행 가능한 타입, 정책, 생성 산출물, 운영 UI, 관측 및 복구 경계로 유지합니다. |

LLM 호출은 일반 사용자 요청 경로의 필수 단계가 아닙니다. `llm-*` 패키지는 필요한 제품이 명시적으로
조합하는 선택 가능한 기능입니다.

## 현재 사용 가능한 기반

아래는 프레임워크 전체의 production-ready 선언이 아니라, 현재 source와 검증 경로가 있는 기반을 설명합니다.
개별 패키지의 정확한 성숙도는 [자동 생성 패키지 카탈로그](#-패키지-카탈로그)를 따릅니다.

- **실행·프로토콜**: Node, Lambda, Cloudflare Workers Host와 HTTP Transport를 조합하고, REST를
  production-ready 계약으로, GraphQL과 tRPC를 beta 계약으로 제공합니다.
- **통합 렌더링**: SSR, SSG, API route, server action, exact-key TTL ISR 경로가 있습니다. 프레젠테이션
  패키지는 beta이며 runtime별 한계는 [Presentation Runtime Support](packages/docs/src/content/docs/en/reference/presentation-runtime-support.md)에
  명시됩니다.
- **클라이언트 연결**: RPC codegen은 TanStack Query hook 출력을, `create-croco-app`은 Apollo 기반 GraphQL
  server/client scaffold를 생성합니다. 이들은 검증된 연결 경로이지 모든 구성의 보편적 호환성 보장이 아닙니다.
- **성장 도메인 블록**: analytics, feature flag, engagement, onboarding, customer health, billing, metering,
  admin 패키지가 각자의 계약과 테스트를 갖춥니다. 이들을 하나의 완결된 성장 제품으로 조합하는 작업은 진행 중입니다.
- **실패·운영 계약**: RFC 7807 Problem, retry, timeout, circuit breaker, idempotency, telemetry, package
  boundary와 public API drift gate를 통해 실패와 복구 가능성을 드러냅니다.

## 개발 중인 제품 경로

로컬 제품 경로는 `ddd-fullstack + Next.js-hosted tRPC` scaffold에서 실행할 수 있습니다.
공개 SSR 상품 페이지에서 합성 test identity로 로그인하고, 입력으로 만든 체험 결과와 확정 사실을
SQLite에 저장한 뒤 사용자·tenant별 private 결과를 조회합니다. 실행·명시 migration·검증·정리는
[같은 소스의 walkthrough](packages/create-croco-app/templates/addons/trpc-nextjs/apps/web/README.md.hbs)를
따릅니다. 이 예제는 로컬 Node 전용이며 production 인증·provider 인증·실결제·warehouse add-on을
지원한다고 주장하지 않습니다. npm 출시 상태와 source 구현 상태는 구분합니다.

- **실제 React Flight 기반 RSC**: 현재 `rsc` 모드는 server-rendered HTML과 JSON payload를 전달하는 beta
  경로입니다. React Flight를 끝까지 연결한 RSC로 간주하지 않습니다.
- **개인화 SSR·서버 실험 배정·캐시 통합**: SSR와 feature/analytics 계약, exact-key ISR은 존재하지만,
  사용자별 정책과 실험 배정, 개인화 캐시 키·무효화, 성능 근거를 하나의 제품 경로로 검증하는 작업은
  남아 있습니다.
- **검색 유입 연동**: Google Search Console 연동과 sitemap 자동화는 현재 출시된 기능이 아닙니다.
- **하나의 운영 UI와 학습 루프**: `admin-react`와 개별 성장 패키지는 존재하지만,
  유입→행동→개입→측정을 하나의 production-ready UI로 제공하지는 않습니다.

열린 GitHub Issue는 우선순위와 계획을 나타낼 뿐, 구현 완료 증거가 아닙니다. 상태 판단은 source, 실행
테스트, 아래의 생성 카탈로그를 함께 따릅니다.

## 의도적으로 소유하지 않는 범위

Croco는 외부 엔진을 재구현하는 범용 플랫폼이 아닙니다. 데이터베이스, 캐시, 검색, 결제, 분석, LLM
제공자는 명시적인 adapter 경계 너머에 둡니다. 반면 개인화 SSR, 서버 실험 배정, 실제 RSC, 캐시·성능 통합,
REST·GraphQL·tRPC와 TanStack Query·Apollo 연결은 Croco가 계속 투자할 제품 경계입니다. Croco는 SSR을
제거하거나 어떤 프레임워크에나 붙이는 SDK로 축소하지 않습니다.

## 🧭 핵심 설계 원칙

Croco는 런타임에서 추측하게 하지 않고, 빌드타임에 의도를 명시하고 검증하며, 사람과 LLM이 모두 이해할 수 있는 실행 가능한 계약을 중심으로 동작해야 합니다.

- **Shift left**: route, DI, policy, runtime capability, package boundary 오류는 가능하면 runtime 예외보다 typecheck, build, lint, codegen, CI 단계에서 먼저 실패해야 합니다.
- **Type is the product**: public API, RPC contract, Problem code, capability, scope, middleware graph는 문서에만 남기지 않고 소비자가 볼 수 있는 타입과 stable artifact로 드러나야 합니다.
- **Explicit over implicit**: decorator와 reflection은 편의 계층일 뿐입니다. 최종 controller, provider, event handler, route, manifest, registration table은 검사 가능한 명시적 산출물로 설명되어야 합니다.
- **Contracts over conventions alone**: route contract, OpenAPI/RPC snapshot, Problem union, public package entrypoint처럼 깨지는 계약은 사람이 눈으로 맞추는 약속보다 자동 검증되는 contract로 관리합니다.
- **Failure is a first-class model**: 실패는 일반 `Error`나 silent fallback으로 숨기지 않고 `Problem`, retry, timeout, circuit breaker, idempotency, exhaustive handling으로 모델링합니다.
- **Observable by default**: request lifecycle, trace, retry, event, Problem, DI scope, telemetry flush 경계는 운영자가 원인을 추적할 수 있는 evidence를 남겨야 합니다.
- **Generated, not hand-wired**: client, OpenAPI/RPC spec, manifest, intent map, docs example, registration table 같은 glue code는 수동 동기화보다 생성과 drift gate를 우선합니다.
- **Production path first**: toy example보다 배포, runtime limitation, compatibility, migration, CI quality gate, zero-credential smoke path를 먼저 설계합니다.
- **LLM-readable architecture**: 안정적인 에러 코드, source location, manifest, intent map, 타입 기반 문서, deterministic generated output을 선호합니다. 사람과 LLM이 같은 구조를 읽고 같은 수정 지점을 찾을 수 있어야 합니다.
- **Composable boundaries**: adapter, middleware graph, policy, runtime capability, package layering 경계를 명확히 하며 core package가 provider/runtime 구현체에 오염되지 않게 합니다.

## 🏗 아키텍처

Croco의 canonical role은 **Kernel, Contracts, Plugins, Application, Profiles, Tooling**입니다. 역할은 요청
실행 순서가 아니며 `docs/package-catalog.json`의 `packageRoles`가 source of truth입니다.
[Architecture Guide](packages/docs/src/content/docs/en/guides/architecture.mdx)가 의존 방향, Host·Transport·Build Target,
런타임 조합을 설명합니다. 패키지 목록과 성숙도는 아래의 자동 생성 카탈로그에서 확인합니다.

---

## 🚀 Quick Start

현재 공개된 first-success 경로는 외부 credential 없이 검증할 수 있는 SaaS REST API입니다. 성장
대시보드나 개인화 데모를 이미 제공하는 것으로 해석하지 않습니다.

```bash
npx create-croco-app@latest my-saas-api --goal saas-api --scope @myorg --no-install --no-git
cd my-saas-api
pnpm install
pnpm demo:smoke
```

`demo:smoke`는 생성된 REST 계약, in-memory SaaS flow, credential 없는 운영 smoke를 검증합니다.

- [Getting Started Guide](packages/docs/src/content/docs/en/guides/getting-started.mdx): scaffold, Auth, Metering,
  Lambda 배포 경로
- [Quick Start Lambda Example](examples/quick-start-lambda/): Auth와 Metering이 포함된 실행 가능한 API
- [SaaS Billing Golden Path](examples/saas-billing-golden-path/): 결제·멤버십·미터링 흐름의 실행 예제

저장소를 clone한 뒤 공개 예제와 README 계약을 다음 명령으로 검증할 수 있습니다.

```bash
pnpm quick-start-lambda:smoke
pnpm saas-billing-golden-path:smoke
pnpm first-success:verify
```

### 베타·마이그레이션 정책

Croco는 베타입니다. 제품 계약을 명확히 하기 위한 breaking change를 허용하되, 알려진
소비자에게는 변경된 계약과 마이그레이션 경로를 명시합니다. 마이그레이션 준비가 되지 않은
사용자는 안내된 마지막 호환 구버전을 고정하고 migration guide와 changeset을 확인한 뒤
업그레이드해야 합니다.

#### 패키지 성숙도 안내

Croco의 package count, group, maturity metadata는 아래 [패키지 카탈로그](#-패키지-카탈로그) 섹션에서 자동 생성됩니다. 사용 전 상태를 확인하세요.

- 🟢 production-ready — 카탈로그의 안정성·문서·검증 gate를 충족
- 🟡 beta — 실행 가능한 계약과 근거가 있지만 제한·마이그레이션·실사용 검증이 남아 있음
- 🔴 alpha/WIP — 개발 중, 사용 시 주의 필요
- ⚠️ deprecated — 대체 패키지 존재, 마이그레이션 권장

### 📂 Package Grouping

Croco package grouping은 `docs/package-catalog.json`의 group metadata와 `packages/*/package.json`에서 생성됩니다. README의 카탈로그가 drift되면 `pnpm docs:catalog:check`가 실패합니다.

#### 기여자를 위한 읽기 순서

1. `framework-context` — DI 컨테이너, 데코레이터 기반
2. `problems-core` — 에러 처리 패턴
3. `protocols-*` → `transports-*` — API 정의 및 실행
4. 도메인 패키지 (`*-core`) — 비즈니스 로직
5. Provider 패키지 (`*-polar`, `*-clerk` 등) — 외부 연동

---

## 📊 벤치마크 및 성능 측정

Croco는 Lambda 콜드스타트 및 실행 성능을 지속적으로 측정하고 있습니다.

벤치마크는 `benchmarks/` 디렉토리에서 관리되며, 다음과 같은 정보를 포함합니다:

- 측정 방법론 및 시나리오 설명
- 최신 기준선(baseline) 및 임계값(threshold) 데이터
- 전용 benchmark workflow에서 최신 5회 green evidence 기반 blocking gate로 동작

자세한 내용은 [benchmark-gate-transition.md](benchmarks/benchmark-gate-transition.md)를 참조하세요.

---

## ⚡ 주요 기능

### 도메인 이벤트 (DDD)

Aggregate Root에서 이벤트를 발행하고, 타입 안전한 핸들러에서 이를 처리합니다.

```typescript typecheck
import { DomainEvent, RegisterEventHandler, type EventHandler } from "@croco/events-core";

class OrderPlacedEvent extends DomainEvent {
  static readonly eventName = "order.placed";

  constructor(public readonly orderId: string) {
    super();
  }
}

@RegisterEventHandler(OrderPlacedEvent)
class OrderPlacedHandler implements EventHandler<OrderPlacedEvent> {
  async handle(event: OrderPlacedEvent): Promise<void> {
    // 비즈니스 로직 처리
    console.log(`Order placed: ${event.orderId}`);
  }
}
```

### 트랜잭션 관리 (Unit of Work)

데코레이터 하나로 트랜잭션 경계를 설정하고, `AsyncLocalStorage`를 통해 컨텍스트를 전파합니다.

```typescript typecheck
import { Component } from "@croco/framework-context";
import { Transactional } from "@croco/tx-core";
import type { TxManager } from "@croco/tx-core";

type CreateOrderDto = {
  orderId: string;
};

@Component()
class OrderService {
  constructor(readonly txManager: TxManager<unknown>) {}

  @Transactional<OrderService>((service) => service.txManager)
  async placeOrder(dto: CreateOrderDto): Promise<CreateOrderDto> {
    // 여러 리포지토리가 동일한 트랜잭션 내에서 동작합니다.
    return dto;
  }
}
```

### 문제 상세화 (Problem Details)

RFC 7807 표준을 따르는 일관된 에러 응답 형식을 제공합니다.

```typescript typecheck
import { ProblemFactory } from "@croco/problems-core";

throw ProblemFactory.notFound("user/not-found", "사용자를 찾을 수 없습니다.");
```

실패 처리 기준은 [Failure Semantics](packages/docs/src/content/docs/en/guides/failure-semantics.mdx)를 따릅니다. `ProblemCategory`는 복구 가능성, `code`는 패키지별 안정 식별자를 나타내며, `retry-core`는 기본적으로 `InternalServerError`와 `TooManyRequests`만 재시도 가능한 실패로 소비합니다.

---

## 🚀 시작하기

### 설치

```bash
# 모노레포 클론
git clone https://github.com/croco-dev/framework.git
cd framework

# 의존성 설치
pnpm install

# 빌드
pnpm build
```

### 빠른 시작 - HTTP API 서버

```typescript typecheck
import { Component } from "@croco/framework-context";
import { createApplicationRuntime } from "@croco/framework-module";
import { createLambdaHost } from "@croco/preset-lambda";
import { Body, Controller, Get, Post } from "@croco/protocols-rest";
import { createApp } from "@croco/transports-http";

@Component()
@Controller("/users")
class UserController {
  @Get("/")
  async list() {
    return [{ id: 1, name: "John" }];
  }

  @Post("/")
  async create(@Body() body: { name: string }) {
    return { id: 2, name: body.name };
  }
}

const runtime = createApplicationRuntime();
const app = runtime.run(() =>
  createApp({
    controllers: [UserController],
  }),
);

const lambdaHost = createLambdaHost(app);
export const handler = runtime.bindHostCallback(lambdaHost);
```

여기서 `@croco/preset-lambda`는 Lambda invocation 수명주기를 소유하는 Host이고,
`@croco/transports-http`는 HTTP 요청을 실행하는 Transport입니다. Node에서는
`@croco/preset-node`의 `createNodeHost()`로 Host만 교체합니다.

### 핵심 패키지 사용법

#### 1. 의존성 주입 (@croco/framework-context)

```typescript typecheck
import { Component, Container } from "@croco/framework-context";

@Component()
class UserService {
  async getUser(id: string): Promise<{ id: string; name: string }> {
    return { id, name: "John" };
  }
}

// 자동 singleton 등록, 생성자 주입 지원
const service = Container.get(UserService);
void service;
```

#### 2. 에러 처리 (@croco/problems-core)

```typescript typecheck
import { ProblemFactory } from "@croco/problems-core";

// RFC 7807 Problem 기반 에러
throw ProblemFactory.notFound("user/not-found", "사용자를 찾을 수 없습니다.");

// 자동으로 404 + application/problem+json 응답
```

#### 3. 재시도 & 서킷브레이커 (@croco/retry-core)

```typescript typecheck
import { Retryable, Recover } from "@croco/retry-core";

type Data = { status: number } | { cached: true };

class ExternalApiService {
  @Retryable({ maxAttempts: 3, backoff: { delay: 100, multiplier: 2 } })
  async fetchData(): Promise<Data> {
    return { status: (await fetch("https://api.example.com/data")).status };
  }

  @Recover()
  async recoverFromFailure(error: Error): Promise<Data> {
    console.warn("All retries failed", error);
    return { cached: true };
  }
}
```

#### 4. 분산 추적 (@croco/telemetry-api)

```typescript typecheck
import { Trace } from "@croco/telemetry-api";

type CreateOrderDto = {
  orderId: string;
};

class OrderService {
  @Trace({ name: "order.create" })
  async createOrder(dto: CreateOrderDto): Promise<CreateOrderDto> {
    // 자동으로 OpenTelemetry Span 생성
    return dto;
  }
}
```

## 🗺️ 로드맵 — 1.0 readiness status

Croco 1.0 readiness는 날짜만 있는 phase 목록이 아니라 checked source와 gate로 추적합니다.

Current 1.0 spine status: 18 spine packages; 10 production-ready, 8 beta, 0 alpha/WIP, 0 deprecated; 8 beta promotion records.

| Track                   | Current status                                                                                      | Checked source / gate                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1.0 spine package scope | `docs/package-catalog.json`의 `spine.packages`가 release-critical compatibility scope를 정의합니다. | `pnpm docs:catalog:check`, `pnpm spine-promotion:check`                                             |
| First-success path      | Quick-start Lambda와 SaaS billing golden path가 public first-success commands로 고정되어 있습니다.  | `pnpm first-success:verify`, `pnpm quick-start-lambda:smoke`, `pnpm saas-billing-golden-path:smoke` |
| Release evidence        | Alpha/release smoke, provenance, spine evidence는 release docs와 CI gate에서 확인합니다.            | `pnpm release-docs:check`, `pnpm release:spine-evidence`                                            |
| Package maturity        | production-ready, beta, alpha/WIP, deprecated 상태는 catalog metadata에서 생성됩니다.               | `pnpm docs:catalog:check`, `pnpm production-ready:check`                                            |

Follow-up work is tracked in GitHub Issues and in [Croco 1.0 Spine](docs/release/croco-1.0-spine.md), with status rendered from checked repository metadata.

---

<!-- CROCO:PACKAGE-CATALOG:START -->

## 📦 패키지 카탈로그

> 이 섹션은 `pnpm docs:catalog:write`로 생성됩니다. 패키지 이름과 경로는 `packages/*/package.json`에서 읽고, 그룹/성숙도는 `docs/package-catalog.json`에서 관리합니다.

현재 카탈로그는 **142개 public package**를 추적합니다. Private package 2개는 publish 카탈로그에서 제외됩니다. 문서 커버리지 상세는 [docs/package-docs-report.md](docs/package-docs-report.md)를 확인하세요.

### Croco 1.0 Spine

Croco 1.0 spine은 18개 package를 release-critical compatibility scope로 고정합니다. Source of truth는 `docs/package-catalog.json`의 `spine.packages`이며, 운영 가이드와 후속 release-gate issue 목록은 [Croco 1.0 Spine](docs/release/croco-1.0-spine.md)에 있습니다.

Spine membership is not a maturity claim: production-ready packages already have the strongest evidence gates, beta spine packages are allowed while their 1.0 gates harden, and non-spine beta/alpha packages do not block 1.0 unless they are pulled into a golden path or certified adapter path.

Current 1.0 spine status: 18 spine packages; 10 production-ready, 8 beta, 0 alpha/WIP, 0 deprecated; 8 beta promotion records.

| Generated status                | Count | Source                                       |
| ------------------------------- | ----: | -------------------------------------------- |
| Spine packages                  |    18 | `docs/package-catalog.json` `spine.packages` |
| Production-ready spine packages |    10 | `maturity.production.packages`               |
| Beta spine packages             |     8 | `maturity.beta.packages`                     |
| Alpha/WIP spine packages        |     0 | `maturity.alpha.packages`                    |
| Deprecated spine packages       |     0 | `maturity.deprecated.packages`               |
| Beta promotion records          |     8 | `spine.promotion.packages`                   |

| Package                     | Group       | Maturity            | Directory                     |
| --------------------------- | ----------- | ------------------- | ----------------------------- |
| `@croco/framework-context`  | Core        | 🟢 production-ready | `packages/framework-context`  |
| `@croco/problems-core`      | Core        | 🟢 production-ready | `packages/problems-core`      |
| `@croco/protocols-core`     | Protocol    | 🟡 beta             | `packages/protocols-core`     |
| `@croco/protocols-rest`     | Protocol    | 🟢 production-ready | `packages/protocols-rest`     |
| `@croco/openapi-spec`       | Protocol    | 🟡 beta             | `packages/openapi-spec`       |
| `@croco/rpc-codegen`        | Protocol    | 🟡 beta             | `packages/rpc-codegen`        |
| `@croco/transports-http`    | Transport   | 🟢 production-ready | `packages/transports-http`    |
| `@croco/telemetry-api`      | Integration | 🟢 production-ready | `packages/telemetry-api`      |
| `@croco/telemetry-sdk-node` | Integration | 🟢 production-ready | `packages/telemetry-sdk-node` |
| `@croco/tx-core`            | Core        | 🟢 production-ready | `packages/tx-core`            |
| `@croco/tx-drizzle`         | Core        | 🟢 production-ready | `packages/tx-drizzle`         |
| `@croco/events-core`        | Core        | 🟢 production-ready | `packages/events-core`        |
| `@croco/events-tx`          | Core        | 🟡 beta             | `packages/events-tx`          |
| `@croco/retry-core`         | Core        | 🟢 production-ready | `packages/retry-core`         |
| `@croco/idempotency-core`   | Core        | 🟡 beta             | `packages/idempotency-core`   |
| `@croco/testing`            | Tooling     | 🟡 beta             | `packages/testing`            |
| `create-croco-app`          | Tooling     | 🟡 beta             | `packages/create-croco-app`   |
| `@croco/cli`                | Tooling     | 🟡 beta             | `packages/cli`                |

### Canonical Package Roles

| Package                                | Canonical role | Subtype       | Domain                  | Runtime claims                            |
| -------------------------------------- | -------------- | ------------- | ----------------------- | ----------------------------------------- |
| `@croco/access-core`                   | Contracts      | domain        | Access                  | unclaimed                                 |
| `@croco/access-drizzle`                | Plugins        | provider      | Access control          | node, lambda                              |
| `@croco/admin-core`                    | Contracts      | domain        | Admin                   | unclaimed                                 |
| `@croco/admin-generated`               | Tooling        | codegen       | Admin Generated         | unclaimed                                 |
| `@croco/admin-ops`                     | Contracts      | domain        | Admin Ops               | unclaimed                                 |
| `@croco/admin-postgres`                | Plugins        | provider      | Admin                   | node                                      |
| `@croco/admin-react`                   | Plugins        | presentation  | Admin React             | browser, node                             |
| `@croco/ai-usage`                      | Plugins        | integration   | AI Usage                | unclaimed                                 |
| `@croco/analytics-core`                | Contracts      | domain        | Analytics               | unclaimed                                 |
| `@croco/analytics-drizzle`             | Plugins        | provider      | Analytics               | node, lambda                              |
| `@croco/analytics-posthog`             | Plugins        | integration   | Analytics               | node, lambda                              |
| `@croco/architecture-policy`           | Tooling        | policy        | Architecture Policy     | unclaimed                                 |
| `@croco/audit-core`                    | Contracts      | domain        | Audit                   | unclaimed                                 |
| `@croco/audit-drizzle`                 | Plugins        | provider      | Audit                   | node, lambda                              |
| `@croco/auth-better-auth`              | Plugins        | provider      | Auth                    | node, lambda                              |
| `@croco/auth-clerk`                    | Plugins        | provider      | Auth                    | node, lambda                              |
| `@croco/auth-core`                     | Contracts      | domain        | Auth                    | unclaimed                                 |
| `@croco/auth-drizzle`                  | Plugins        | provider      | Auth                    | node, lambda                              |
| `@croco/batch-core`                    | Contracts      | domain        | Batch                   | unclaimed                                 |
| `@croco/batch-qstash`                  | Plugins        | provider      | Batch                   | node, lambda                              |
| `@croco/billing-core`                  | Contracts      | domain        | Billing                 | unclaimed                                 |
| `@croco/billing-drizzle`               | Plugins        | provider      | Billing                 | node, lambda                              |
| `@croco/billing-polar`                 | Plugins        | provider      | Billing                 | node, lambda                              |
| `@croco/cache-core`                    | Contracts      | domain        | Cache                   | unclaimed                                 |
| `@croco/cli`                           | Tooling        | cli           | Cli                     | unclaimed                                 |
| `@croco/cohort-core`                   | Contracts      | domain        | Cohorts                 | unclaimed                                 |
| `@croco/cohort-drizzle`                | Plugins        | provider      | Cohorts                 | node, lambda                              |
| `create-croco-app`                     | Tooling        | cli           | Create Croco App        | unclaimed                                 |
| `@croco/credits-core`                  | Contracts      | domain        | Credits                 | unclaimed                                 |
| `@croco/credits-drizzle`               | Plugins        | provider      | Credits                 | node, lambda                              |
| `@croco/customer-health-core`          | Contracts      | domain        | Customer Health         | unclaimed                                 |
| `@croco/customer-health-drizzle`       | Plugins        | provider      | Customer health         | node, lambda                              |
| `@croco/dataloader-core`               | Contracts      | domain        | Dataloader              | unclaimed                                 |
| `@croco/diagnostics-core`              | Kernel         | runtime       | Diagnostics             | unclaimed                                 |
| `@croco/engagement-core`               | Contracts      | domain        | Engagement              | unclaimed                                 |
| `@croco/engagement-drizzle`            | Plugins        | provider      | Engagement              | node, lambda                              |
| `@croco/entitlements-core`             | Contracts      | domain        | Entitlements            | unclaimed                                 |
| `@croco/entitlements-drizzle`          | Plugins        | provider      | Entitlements            | node, lambda                              |
| `@croco/esbuild-plugin`                | Tooling        | build-target  | Esbuild Plugin          | unclaimed                                 |
| `@croco/etl-core`                      | Contracts      | domain        | ETL                     | unclaimed                                 |
| `@croco/etl-events-tx`                 | Plugins        | integration   | ETL                     | node                                      |
| `@croco/events-core`                   | Contracts      | domain        | Events                  | unclaimed                                 |
| `@croco/events-inmemory`               | Plugins        | provider      | Events Inmemory         | node                                      |
| `@croco/events-tx`                     | Plugins        | integration   | Events Tx               | unclaimed                                 |
| `@croco/execution-core`                | Contracts      | domain        | Execution               | unclaimed                                 |
| `@croco/execution-drizzle`             | Plugins        | provider      | Execution               | node, lambda                              |
| `@croco/experience-core`               | Contracts      | domain        | Experiences             | unclaimed                                 |
| `@croco/experience-drizzle`            | Plugins        | provider      | Experiences             | node, lambda                              |
| `@croco/features-core`                 | Contracts      | domain        | Features                | unclaimed                                 |
| `@croco/features-drizzle`              | Plugins        | provider      | Features                | node, lambda                              |
| `@croco/features-posthog`              | Plugins        | integration   | Feature flags           | node, lambda                              |
| `@croco/framework-config`              | Kernel         | runtime       | Framework Config        | unclaimed                                 |
| `@croco/framework-context`             | Kernel         | runtime       | Framework Context       | unclaimed                                 |
| `@croco/framework-logger`              | Kernel         | runtime       | Framework Logger        | unclaimed                                 |
| `@croco/framework-module`              | Kernel         | runtime       | Framework Module        | unclaimed                                 |
| `@croco/framework-preset`              | Tooling        | build-target  | Framework Preset        | unclaimed                                 |
| `@croco/framework-routes`              | Plugins        | integration   | Framework Routes        | unclaimed                                 |
| `@croco/frontend-cloudflare`           | Plugins        | presentation  | Frontend SSR            | cloudflare-workers                        |
| `@croco/frontend-problems`             | Plugins        | presentation  | Frontend Problems       | browser, cloudflare-workers               |
| `@croco/frontend-react`                | Plugins        | presentation  | Frontend React          | browser, node                             |
| `@croco/frontend-vite`                 | Tooling        | build-target  | Frontend Vite           | node, browser, cloudflare-workers         |
| `@croco/gamification-core`             | Contracts      | domain        | Gamification            | unclaimed                                 |
| `@croco/gamification-drizzle`          | Plugins        | provider      | Gamification            | node, lambda                              |
| `@croco/gid-core`                      | Contracts      | domain        | Gid                     | unclaimed                                 |
| `@croco/governance-core`               | Contracts      | domain        | Governance              | unclaimed                                 |
| `@croco/health-core`                   | Contracts      | domain        | Health                  | unclaimed                                 |
| `@croco/idempotency-core`              | Contracts      | domain        | Idempotency             | unclaimed                                 |
| `@croco/impersonation-core`            | Contracts      | domain        | Impersonation           | unclaimed                                 |
| `@croco/integrations-posthog`          | Plugins        | integration   | PostHog                 | node, lambda                              |
| `@croco/invitation-core`               | Contracts      | domain        | Invitation              | unclaimed                                 |
| `@croco/invitation-drizzle`            | Plugins        | provider      | Invitation              | node, lambda                              |
| `@croco/lifecycle-core`                | Contracts      | domain        | Lifecycle               | unclaimed                                 |
| `@croco/lifecycle-drizzle`             | Plugins        | provider      | Lifecycle               | node, lambda                              |
| `@croco/membership-core`               | Contracts      | domain        | Membership              | unclaimed                                 |
| `@croco/membership-drizzle`            | Plugins        | provider      | Membership              | node, lambda                              |
| `@croco/meta-vite`                     | Tooling        | build-target  | Frontend routing        | node, lambda, cloudflare-workers, browser |
| `@croco/metering-core`                 | Contracts      | domain        | Metering                | unclaimed                                 |
| `@croco/metering-drizzle`              | Plugins        | provider      | Metering                | node, lambda                              |
| `@croco/metering-upstash`              | Plugins        | provider      | Metering                | node, lambda                              |
| `@croco/metrics-billing`               | Plugins        | provider      | Metrics                 | node, lambda, cloudflare-workers          |
| `@croco/metrics-core`                  | Contracts      | domain        | Metrics                 | unclaimed                                 |
| `@croco/migration-runner`              | Tooling        | migration     | Migration Runner        | unclaimed                                 |
| `@croco/notifications-core`            | Contracts      | domain        | Notifications           | unclaimed                                 |
| `@croco/notifications-fcm`             | Plugins        | provider      | Notifications           | node, lambda                              |
| `@croco/notifications-react-email`     | Plugins        | presentation  | Notifications           | node, lambda                              |
| `@croco/notifications-resend`          | Plugins        | provider      | Notifications           | node, lambda, cloudflare-workers          |
| `@croco/onboarding-core`               | Contracts      | domain        | Onboarding              | unclaimed                                 |
| `@croco/onboarding-drizzle`            | Plugins        | provider      | Onboarding              | node, lambda                              |
| `@croco/openapi-spec`                  | Tooling        | codegen       | Openapi Spec            | unclaimed                                 |
| `@croco/outbox-core`                   | Contracts      | domain        | Outbox                  | unclaimed                                 |
| `@croco/pagination-core`               | Contracts      | domain        | Pagination              | unclaimed                                 |
| `@croco/presentation-preset`           | Profiles       | composition   | Presentation preset     | node, lambda, cloudflare-workers, browser |
| `@croco/preset-cloudflare`             | Plugins        | host          | Cloudflare Workers host | cloudflare-workers                        |
| `@croco/preset-lambda`                 | Plugins        | host          | AWS Lambda host         | lambda                                    |
| `@croco/preset-node`                   | Plugins        | host          | Node host               | node                                      |
| `@croco/problems-core`                 | Kernel         | runtime       | Problems                | unclaimed                                 |
| `@croco/promotions-core`               | Contracts      | domain        | Promotions              | unclaimed                                 |
| `@croco/promotions-drizzle`            | Plugins        | provider      | Promotions              | node, lambda                              |
| `@croco/protocol-codegen`              | Tooling        | codegen       | Protocol Codegen        | unclaimed                                 |
| `@croco/protocols-core`                | Contracts      | protocol      | Protocols               | unclaimed                                 |
| `@croco/protocols-graphql`             | Plugins        | protocol      | Protocols Graphql       | unclaimed                                 |
| `@croco/protocols-rest`                | Contracts      | protocol      | Protocols Rest          | unclaimed                                 |
| `@croco/protocols-trpc`                | Plugins        | protocol      | Protocols Trpc          | node, cloudflare-workers                  |
| `@croco/ratelimit-core`                | Contracts      | domain        | Ratelimit               | unclaimed                                 |
| `@croco/ratelimit-upstash`             | Plugins        | provider      | Rate limiting           | node, lambda, cloudflare-workers          |
| `@croco/referral-core`                 | Contracts      | domain        | Referrals               | unclaimed                                 |
| `@croco/referral-drizzle`              | Plugins        | provider      | Referrals               | node, lambda                              |
| `@croco/repository-core`               | Contracts      | domain        | Repository              | unclaimed                                 |
| `@croco/research-core`                 | Contracts      | domain        | Research                | unclaimed                                 |
| `@croco/research-drizzle`              | Plugins        | provider      | Research                | node, lambda                              |
| `@croco/retry-core`                    | Contracts      | domain        | Retry                   | unclaimed                                 |
| `@croco/rpc-codegen`                   | Tooling        | codegen       | Rpc Codegen             | unclaimed                                 |
| `@croco/search-core`                   | Contracts      | domain        | Search                  | unclaimed                                 |
| `@croco/search-drizzle`                | Plugins        | provider      | Search                  | node, lambda                              |
| `@croco/search-meilisearch`            | Plugins        | provider      | Search                  | node, lambda                              |
| `@croco/seo-core`                      | Contracts      | domain        | Public pages            | unclaimed                                 |
| `@croco/storage-cloudflare`            | Plugins        | provider      | Storage                 | node, lambda                              |
| `@croco/storage-cloudinary`            | Plugins        | provider      | Storage                 | node, lambda                              |
| `@croco/storage-core`                  | Contracts      | domain        | Storage                 | unclaimed                                 |
| `@croco/storage-r2`                    | Plugins        | provider      | Storage                 | node, lambda                              |
| `@croco/storage-s3`                    | Plugins        | provider      | Storage                 | node, lambda                              |
| `@croco/tasks-core`                    | Contracts      | domain        | Tasks                   | unclaimed                                 |
| `@croco/tasks-qstash`                  | Plugins        | provider      | Tasks                   | node, lambda                              |
| `@croco/tasks-sqs`                     | Plugins        | provider      | Tasks                   | node, lambda                              |
| `@croco/telemetry-api`                 | Contracts      | observability | Telemetry               | node, lambda, cloudflare-workers, browser |
| `@croco/telemetry-sdk-node`            | Plugins        | integration   | Telemetry               | node, lambda                              |
| `@croco/tenant-core`                   | Contracts      | domain        | Tenant                  | unclaimed                                 |
| `@croco/testing`                       | Tooling        | testing       | Testing                 | unclaimed                                 |
| `@croco/testing-resources`             | Tooling        | testing       | Testing Resources       | unclaimed                                 |
| `@croco/transports-cloudflare-workers` | Plugins        | host          | Cloudflare Workers host | cloudflare-workers                        |
| `@croco/transports-graphql`            | Plugins        | transport     | GraphQL transport       | node, lambda, cloudflare-workers          |
| `@croco/transports-http`               | Plugins        | transport     | HTTP transport          | node, lambda                              |
| `@croco/triggers-core`                 | Contracts      | domain        | Triggers                | unclaimed                                 |
| `@croco/triggers-qstash`               | Plugins        | provider      | Triggers                | node, lambda                              |
| `@croco/tx-core`                       | Contracts      | domain        | Tx                      | unclaimed                                 |
| `@croco/tx-drizzle`                    | Plugins        | provider      | Tx Drizzle              | unclaimed                                 |
| `@croco/ui-astryx`                     | Plugins        | presentation  | Astryx UI               | browser, node                             |
| `@croco/warehouse-core`                | Contracts      | domain        | Warehouse               | browser, node, lambda, cloudflare-workers |
| `@croco/warehouse-postgres`            | Plugins        | provider      | Warehouse               | node, lambda                              |
| `@croco/warehouse-tooling`             | Tooling        | build-target  | Warehouse               | node                                      |
| `@croco/webhooks-core`                 | Contracts      | domain        | Webhooks                | unclaimed                                 |
| `@croco/workflow-core`                 | Contracts      | domain        | Workflow                | unclaimed                                 |

### Secondary Inventory Groups

These historical inventory buckets retain certification scope and discovery metadata. They are not top-level package roles or dependency layers; `packageRoles` is authoritative.

| 그룹         | 설명                                                                                                   | 패키지 수 |
| ------------ | ------------------------------------------------------------------------------------------------------ | --------: |
| Core         | Framework primitives, context, reliability, transactions, and cross-cutting core utilities             |        23 |
| Domain       | Business-domain APIs and package-level abstractions                                                    |        39 |
| Provider     | Concrete datastore, SaaS provider, and external service adapters                                       |        42 |
| Integration  | Analytics, feature-flag, and observability integrations                                                |         6 |
| Protocol     | API protocol definitions and code generation                                                           |         8 |
| Transport    | Protocol transports that execute application surfaces independently from deployment hosts              |         2 |
| Host         | Runtime lifecycle adapters for Node processes, Lambda invocations, and Cloudflare Workers fetch events |         4 |
| Build Target | Build-time entrypoint, output, format, and bundling contracts without runtime lifecycle ownership      |         1 |
| Presentation | Frontend, SSR, and presentation-layer adapters                                                         |         9 |
| Tooling      | CLIs, scaffolds, migration tools, and repository build-time helpers                                    |         8 |

### Maturity Guide

Adapter 경계와 공식 우선순위, compatibility certification checklist는 [Adapter Ecosystem](packages/docs/src/content/docs/en/reference/adapter-ecosystem.md)에 정의되어 있습니다. 성숙도 승급 기준은 [Provider Maturity Gates](packages/docs/src/content/docs/en/reference/provider-maturity.md)와 [Presentation Runtime Support](packages/docs/src/content/docs/en/reference/presentation-runtime-support.md)에 정의되어 있으며, package test 존재 여부만으로 production-ready나 certified compatibility를 의미하지 않습니다. 1.0 spine은 release scope이고, production-ready는 package evidence state이며, certified adapter는 adapter/runtime/contract별 evidence state입니다.

| 상태                | 의미                                | 전체 public 패키지 수 |
| ------------------- | ----------------------------------- | --------------------: |
| 🟢 production-ready | 안정화, 적극 사용 권장              |                    23 |
| 🟡 beta             | 기능 완성, 실사용 검증 중           |                    78 |
| 🔴 alpha/WIP        | 개발 중, 사용 시 주의 필요          |                    41 |
| ⚠️ deprecated       | 대체 패키지 존재, 마이그레이션 권장 |                     0 |

### Extension & Adapter Matrix

> 이 섹션은 `docs/package-catalog.json`의 `extensionMatrix` metadata에서 생성됩니다. 성숙도와 package test 존재 여부는 별도 열로 표시합니다.

Adapter category definitions, official priorities, package naming rules, minimum compatibility criteria, and the certification checklist live in [Adapter Ecosystem](packages/docs/src/content/docs/en/reference/adapter-ecosystem.md). Certification state is rendered from `docs/package-catalog.json` `certification.records` and is scoped to package, contract, runtime, package version, and evidence status.

Certification policy: extension packages in Provider, Integration, Transport, Host, Presentation require a certified record when maturity is `production` or when public docs make a Croco compatibility claim; candidate records require present liveSmoke evidence, and extension packages without those triggers render as not-applicable until candidate evidence is recorded.

Runtime columns: Node는 장기 실행 서버/CLI, Lambda는 서버리스 함수, Workers는 Cloudflare Workers, Frontend는 browser/SSR frontend integration을 의미합니다.

#### Provider

| Package                          | Role / subtype     | Domain          | Adapter                                                                            | Node | Lambda | Workers | Frontend | Required env/config                                                                                                    | Peer deps                                                                                 | Features                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Maturity     | Package tests     | Certification                                                                                      |
| -------------------------------- | ------------------ | --------------- | ---------------------------------------------------------------------------------- | ---- | ------ | ------- | -------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------- | -------------------------------------------------------------------------------------------------- |
| `@croco/access-drizzle`          | Plugins / provider | Access control  | Drizzle repository                                                                 | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | drizzle-orm                                                                               | permission checks<br>policy storage                                                                                                                                                                                                                                                                                                                                                                                                                              | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/admin-postgres`          | Plugins / provider | Admin           | PostgreSQL Customer Explorer repository and timeline source                        | yes  | -      | -       | -        | PostgreSQL connection supplied by app                                                                                  | -                                                                                         | scoped immutable samples<br>atomic audited note revisions<br>explicit retention purge<br>bounded live source keyset pagination                                                                                                                                                                                                                                                                                                                                   | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/analytics-drizzle`       | Plugins / provider | Analytics       | Transactional PostgreSQL fact history and enrichment store                         | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | source receipt and projected row identity<br>atomic multi-projection append<br>effective and known time reads<br>revision compare-and-set<br>subject deletion tombstones<br>bounded enrichment run compare-and-set<br>durable classification results and usage receipts                                                                                                                                                                                          | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/audit-drizzle`           | Plugins / provider | Audit           | Drizzle repository                                                                 | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | -                                                                                         | audit event persistence<br>tenant audit lookup                                                                                                                                                                                                                                                                                                                                                                                                                   | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/auth-better-auth`        | Plugins / provider | Auth            | Better Auth + Drizzle provider                                                     | yes  | yes    | -       | -        | BETTER_AUTH_URL<br>BETTER_AUTH_SECRET<br>BETTER_AUTH_WEBHOOK_SECRET optional                                           | -                                                                                         | session auth<br>webhooks<br>Drizzle schema<br>shared auth conformance<br>readiness diagnostics<br>optional live smoke                                                                                                                                                                                                                                                                                                                                            | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/auth-clerk`              | Plugins / provider | Auth            | Clerk Backend provider                                                             | yes  | yes    | -       | -        | CLERK_SECRET_KEY<br>CLERK_PUBLISHABLE_KEY optional<br>CLERK_WEBHOOK_SECRET optional                                    | -                                                                                         | token auth<br>Workers alpha subset via /workers: cookie/bearer, session status/revoke, tenant mapping; nodejs_compat required<br>Workers webhook and user/organization administration unclaimed; full SaaS bootstrap and live certification unverified<br>session management<br>organizations<br>webhooks<br>shared auth conformance<br>readiness diagnostics<br>optional live smoke                                                                             | 🔴 alpha/WIP | has package tests | uncertified (0.0.4)<br>@croco/auth-core/AuthProvider<br>node<br>lambda<br>missing: liveSmoke       |
| `@croco/auth-drizzle`            | Plugins / provider | Auth            | Drizzle store                                                                      | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | drizzle-orm                                                                               | API key store<br>role registry                                                                                                                                                                                                                                                                                                                                                                                                                                   | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/batch-qstash`            | Plugins / provider | Batch           | QStash chunk executor                                                              | yes  | yes    | -       | -        | QSTASH_TOKEN<br>public webhook URL                                                                                     | -                                                                                         | chunk scheduling<br>checkpoint resume<br>idempotent publish<br>shared conformance<br>redacted upstream Problems                                                                                                                                                                                                                                                                                                                                                  | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/billing-drizzle`         | Plugins / provider | Billing         | PostgreSQL billing lifecycle and cancellation session store                        | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | revision compare-and-set<br>durable lifecycle commands<br>scoped cancellation sessions<br>audited choice policy revisions                                                                                                                                                                                                                                                                                                                                        | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/billing-polar`           | Plugins / provider | Billing         | Polar billing gateway                                                              | yes  | yes    | -       | -        | POLAR_ACCESS_TOKEN<br>POLAR_WEBHOOK_SECRET<br>POLAR_ORGANIZATION_ID optional                                           | -                                                                                         | checkout<br>webhooks<br>subscription lifecycle<br>customer portal<br>usage billing<br>durable usage delivery<br>customer meter state<br>explicit licensed-quantity unsupported diagnostic                                                                                                                                                                                                                                                                        | 🟡 beta      | has package tests | uncertified (0.0.4)<br>@croco/billing-core/BillingGateway<br>node<br>lambda<br>missing: liveSmoke  |
| `@croco/cohort-drizzle`          | Plugins / provider | Cohorts         | PostgreSQL cohort source and publication store                                     | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | registered normalized source mappings<br>bounded cohort runs<br>checkpointed membership snapshots<br>compare-and-set publication                                                                                                                                                                                                                                                                                                                                 | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/credits-drizzle`         | Plugins / provider | Credits         | Transactional Drizzle credit ledger                                                | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | atomic credit ledger persistence<br>concurrent overdraft prevention<br>durable idempotency<br>bounded grant expiry<br>deterministic ledger history                                                                                                                                                                                                                                                                                                               | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/customer-health-drizzle` | Plugins / provider | Customer health | Drizzle repository                                                                 | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | drizzle-orm                                                                               | health score persistence<br>customer health lookup                                                                                                                                                                                                                                                                                                                                                                                                               | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/engagement-drizzle`      | Plugins / provider | Engagement      | Transactional Drizzle engagement store                                             | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | tenant-scoped contact endpoints<br>durable preferences and suppressions<br>logical dispatch idempotency<br>normalized delivery event deduplication<br>compare-and-set endpoint invalidation<br>deterministic delivery history                                                                                                                                                                                                                                    | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/entitlements-drizzle`    | Plugins / provider | Entitlements    | Drizzle repository                                                                 | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | drizzle-orm                                                                               | entitlement persistence<br>billing entitlement lookup                                                                                                                                                                                                                                                                                                                                                                                                            | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/execution-drizzle`       | Plugins / provider | Execution       | Drizzle execution store                                                            | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | drizzle-orm                                                                               | execution state persistence<br>retryable failure records                                                                                                                                                                                                                                                                                                                                                                                                         | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/experience-drizzle`      | Plugins / provider | Experiences     | PostgreSQL experience configuration and receipt store                              | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | revisioned publication and audit<br>atomic exposure reservations<br>durable display and dismissal receipts                                                                                                                                                                                                                                                                                                                                                       | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/features-drizzle`        | Plugins / provider | Features        | PostgreSQL policy release store                                                    | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | revisioned policy publication<br>scoped activation and receipts                                                                                                                                                                                                                                                                                                                                                                                                  | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/gamification-drizzle`    | Plugins / provider | Gamification    | PostgreSQL recurring mission, cooperative challenge, and achievement reward stores | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | explicit participation intervals<br>transactional capped contributions<br>durable finalization receipt and completion intent<br>privacy erasure<br>immutable audited policy versions<br>durable selection and family cap reservation<br>separate bounded fallback<br>append-only achievement points<br>unique badge ownership<br>same-identity recovery<br>immutable mission definitions<br>recurring period progress<br>atomic evidence and completion receipts | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/invitation-drizzle`      | Plugins / provider | Invitation      | Drizzle repository                                                                 | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | -                                                                                         | invitation persistence<br>transaction-aware repository                                                                                                                                                                                                                                                                                                                                                                                                           | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/lifecycle-drizzle`       | Plugins / provider | Lifecycle       | PostgreSQL Journey episode and action intent store                                 | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | tenant-scoped reentry uniqueness<br>atomic episode and action admission<br>leased durable wake claims<br>pinned definitions and audit receipts                                                                                                                                                                                                                                                                                                                   | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/membership-drizzle`      | Plugins / provider | Membership      | Drizzle repository                                                                 | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | -                                                                                         | membership persistence<br>transaction-aware repository                                                                                                                                                                                                                                                                                                                                                                                                           | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/metering-drizzle`        | Plugins / provider | Metering        | Drizzle usage store                                                                | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | -                                                                                         | usage persistence<br>quota lookup<br>migration scripts                                                                                                                                                                                                                                                                                                                                                                                                           | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/metering-upstash`        | Plugins / provider | Metering        | Upstash Redis client adapter                                                       | yes  | yes    | -       | -        | UPSTASH_REDIS_REST_URL<br>UPSTASH_REDIS_REST_TOKEN                                                                     | -                                                                                         | Redis command adapter<br>serverless usage storage<br>shared conformance<br>redacted upstream Problems                                                                                                                                                                                                                                                                                                                                                            | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/metrics-billing`         | Plugins / provider | Metrics         | Billing metrics bridge                                                             | yes  | yes    | yes     | -        | none                                                                                                                   | -                                                                                         | billing event metrics<br>usage aggregation bridge<br>tenant propagation<br>event identity idempotency<br>dropped metric Problems                                                                                                                                                                                                                                                                                                                                 | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/notifications-fcm`       | Plugins / provider | Notifications   | Firebase Cloud Messaging push provider                                             | yes  | yes    | -       | -        | Firebase project ID and explicit credentials supplied by app<br>token resolver supplied by app for persistent dispatch | -                                                                                         | canonical push content<br>one endpoint per dispatch<br>bounded batch concurrency<br>explicit retry and terminal classification<br>provider acceptance evidence<br>opaque token reference resolution<br>redacted Problems and diagnostics<br>opt-in live smoke documentation                                                                                                                                                                                      | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/notifications-resend`    | Plugins / provider | Notifications   | Resend email provider                                                              | yes  | yes    | yes     | -        | RESEND_API_KEY<br>default from address                                                                                 | -                                                                                         | email send<br>rendered template send<br>retry<br>idempotency key<br>explicit capability profile<br>shared capability conformance<br>safe diagnostics<br>redacted upstream Problems<br>optional live smoke<br>Workers nodejs_compat; local workerd and durable Engagement receipts; no live service certification                                                                                                                                                 | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/onboarding-drizzle`      | Plugins / provider | Onboarding      | Drizzle repository                                                                 | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | -                                                                                         | onboarding state persistence<br>step completion storage                                                                                                                                                                                                                                                                                                                                                                                                          | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/promotions-drizzle`      | Plugins / provider | Promotions      | PostgreSQL promotion policy, quote, and claim store                                | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | atomic budget reservations<br>compare-and-set claim transitions<br>deterministic idempotency receipts<br>indeterminate grant reconciliation                                                                                                                                                                                                                                                                                                                      | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/ratelimit-upstash`       | Plugins / provider | Rate limiting   | Upstash Redis rate-limit store                                                     | yes  | yes    | yes     | -        | UPSTASH_REDIS_REST_URL<br>UPSTASH_REDIS_REST_TOKEN                                                                     | @upstash/redis                                                                            | sliding window<br>token bucket<br>fixed window<br>Lua atomicity<br>shared conformance<br>redacted upstream Problems                                                                                                                                                                                                                                                                                                                                              | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/referral-drizzle`        | Plugins / provider | Referrals       | PostgreSQL referral program, link-hash, attribution, and benefit-intent store      | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | hash-only referral links<br>first-valid attribution with held duplicates<br>atomic budget reservations<br>compare-and-set attribution and benefit transitions                                                                                                                                                                                                                                                                                                    | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/research-drizzle`        | Plugins / provider | Research        | Transactional Drizzle research study store                                         | yes  | yes    | -       | -        | PostgreSQL connection supplied by app                                                                                  | drizzle-orm                                                                               | atomic group quota and dispatch admission<br>scoped study/candidate/consent/invitation persistence<br>status history and idempotency<br>private note deletion and retention                                                                                                                                                                                                                                                                                      | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/search-drizzle`          | Plugins / provider | Search          | Drizzle search index                                                               | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | drizzle-orm                                                                               | search document persistence<br>tenant-aware lookup                                                                                                                                                                                                                                                                                                                                                                                                               | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/search-meilisearch`      | Plugins / provider | Search          | Meilisearch engine                                                                 | yes  | yes    | -       | -        | MEILISEARCH_HOST<br>MEILISEARCH_API_KEY                                                                                | -                                                                                         | indexing<br>search<br>tenant tokens<br>search conformance<br>safe diagnostics<br>env-gated live smoke                                                                                                                                                                                                                                                                                                                                                            | 🟡 beta      | has package tests | uncertified (0.0.4)<br>@croco/search-core/SearchEngine<br>node<br>lambda<br>missing: liveSmoke     |
| `@croco/storage-cloudflare`      | Plugins / provider | Storage         | Cloudflare Images provider                                                         | yes  | yes    | -       | -        | CLOUDFLARE_ACCOUNT_ID<br>CLOUDFLARE_API_TOKEN<br>CLOUDFLARE_ACCOUNT_HASH                                               | -                                                                                         | image upload<br>transform URLs<br>upload intents<br>signed URLs<br>storage conformance<br>diagnostics<br>optional live smoke                                                                                                                                                                                                                                                                                                                                     | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/storage-cloudinary`      | Plugins / provider | Storage         | Cloudinary provider                                                                | yes  | yes    | -       | -        | CLOUDINARY_CLOUD_NAME<br>CLOUDINARY_API_KEY<br>CLOUDINARY_API_SECRET                                                   | -                                                                                         | file upload<br>transform URLs<br>upload intents<br>retry<br>storage conformance<br>diagnostics<br>optional live smoke                                                                                                                                                                                                                                                                                                                                            | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/storage-r2`              | Plugins / provider | Storage         | Cloudflare R2 S3-compatible provider                                               | yes  | yes    | -       | -        | R2_ACCOUNT_ID<br>R2_ACCESS_KEY_ID<br>R2_SECRET_ACCESS_KEY<br>R2_BUCKET                                                 | -                                                                                         | put/get/delete<br>signed URLs<br>stream reads<br>retry<br>safe diagnostics<br>env-gated live smoke<br>Workers /workers subset: native R2Bucket binding, nodejs_compat, ranged streams, bounded get; no signing, ACL or automatic retries; local workerd evidence only                                                                                                                                                                                            | 🟡 beta      | has package tests | uncertified (0.0.4)<br>@croco/storage-core/StorageProvider<br>node<br>lambda<br>missing: liveSmoke |
| `@croco/storage-s3`              | Plugins / provider | Storage         | AWS S3 provider (alpha; live identity unverified)                                  | yes  | yes    | -       | -        | S3_BUCKET<br>AWS_REGION                                                                                                | -                                                                                         | put/get/delete/head<br>Web streams and byte ranges<br>signed GET URLs<br>sequential multipart with awaited abort cleanup<br>SDK credential chain<br>Node/Lambda local host smoke                                                                                                                                                                                                                                                                                 | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/tasks-qstash`            | Plugins / provider | Tasks           | QStash task runner                                                                 | yes  | yes    | -       | -        | UPSTASH_QSTASH_TOKEN<br>UPSTASH_QSTASH_DESTINATION_URL                                                                 | -                                                                                         | task publish<br>delay override<br>custom headers<br>deduplication id<br>shared conformance<br>redacted upstream Problems                                                                                                                                                                                                                                                                                                                                         | 🔴 alpha/WIP | has package tests | uncertified (0.0.4)<br>@croco/tasks-core/TaskRunner<br>node<br>lambda<br>missing: liveSmoke        |
| `@croco/tasks-sqs`               | Plugins / provider | Tasks           | AWS SQS publisher and Lambda consumer                                              | yes  | yes    | -       | -        | queueUrl, region, tenantId supplied by app<br>AWS SDK credential chain                                                 | -                                                                                         | versioned task envelopes<br>tenant-bound queue authority<br>Lambda partial batch failures<br>FIFO ordering and scoped deduplication<br>existing TaskRunner execution ledger<br>Node publisher only; no Node poller<br>no-credential conformance and redacted diagnostics<br>local SDK/Lambda fixtures; live AWS unverified                                                                                                                                       | 🔴 alpha/WIP | has package tests | uncertified (0.0.0)<br>@croco/tasks-core/TaskDispatcher<br>node<br>lambda<br>missing: liveSmoke    |
| `@croco/triggers-qstash`         | Plugins / provider | Triggers        | QStash scheduler and webhook handler                                               | yes  | yes    | -       | -        | QSTASH_TOKEN<br>public webhook URL                                                                                     | -                                                                                         | schedule publish<br>webhook verification<br>trigger dispatch<br>shared conformance<br>redacted schedule diagnostics<br>diagnostic-coded webhook failures                                                                                                                                                                                                                                                                                                         | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |
| `@croco/warehouse-postgres`      | Plugins / provider | Warehouse       | PostgreSQL fact warehouse and legacy metrics repository                            | yes  | yes    | -       | -        | database connection supplied by app                                                                                    | @croco/etl-core<br>@croco/execution-core<br>@croco/execution-drizzle<br>drizzle-orm<br>pg | typed fact tables and explicit migrations<br>candidate write receipts and snapshot publication<br>bounded pinned fact reads and privacy suppression<br>legacy metrics persistence<br>plain PostgreSQL schema installation<br>optional TimescaleDB hypertables<br>tenant-scoped event idempotency<br>legacy schema reconciliation                                                                                                                                 | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim                       |

#### Integration

| Package                       | Role / subtype            | Domain        | Adapter                                                    | Node | Lambda | Workers | Frontend | Required env/config                                                                             | Peer deps | Features                                                                                                                                                                                 | Maturity            | Package tests     | Certification                                                                                                           |
| ----------------------------- | ------------------------- | ------------- | ---------------------------------------------------------- | ---- | ------ | ------- | -------- | ----------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `@croco/analytics-posthog`    | Plugins / integration     | Analytics     | PostHog analytics provider                                 | yes  | yes    | -       | -        | POSTHOG_API_KEY<br>POSTHOG_HOST optional                                                        | -         | event capture<br>user/group analytics<br>flush lifecycle<br>disabled-mode skip evidence<br>safe readiness diagnostics                                                                    | 🟡 beta             | has package tests | not-applicable<br>not required until production-ready or compatibility claim                                            |
| `@croco/etl-events-tx`        | Plugins / integration     | ETL           | Transactional outbox to durable warehouse fact integration | yes  | -      | -       | -        | durable outbox, warehouse writer, and quarantine store supplied by app                          | -         | validated server event envelope<br>per-consumer inbox acknowledgement after durable receipt<br>durable quarantine for invalid facts<br>exact-ID retained replay with unavailable history | 🔴 alpha/WIP        | has package tests | not-applicable<br>not required until production-ready or compatibility claim                                            |
| `@croco/features-posthog`     | Plugins / integration     | Feature flags | PostHog feature provider                                   | yes  | yes    | -       | -        | POSTHOG_API_KEY<br>POSTHOG_HOST optional                                                        | -         | feature flag lookup<br>PostHog client reuse                                                                                                                                              | 🟡 beta             | has package tests | not-applicable<br>not required until production-ready or compatibility claim                                            |
| `@croco/integrations-posthog` | Plugins / integration     | PostHog       | Shared PostHog client                                      | yes  | yes    | -       | -        | POSTHOG_API_KEY<br>POSTHOG_HOST optional                                                        | -         | client lifecycle<br>capture flush<br>diagnostics                                                                                                                                         | 🟡 beta             | has package tests | not-applicable<br>not required until production-ready or compatibility claim                                            |
| `@croco/telemetry-api`        | Contracts / observability | Telemetry     | OpenTelemetry application API                              | yes  | yes    | yes     | yes      | none                                                                                            | -         | Trace decorator<br>withSpan<br>recordError<br>trace context lookup<br>browser RPC correlation bridge                                                                                     | 🟢 production-ready | has package tests | certified (0.1.0)<br>@croco/telemetry-api/Trace<br>node<br>lambda<br>cloudflare-workers<br>browser<br>evidence complete |
| `@croco/telemetry-sdk-node`   | Plugins / integration     | Telemetry     | OpenTelemetry Node SDK runtime                             | yes  | yes    | -       | -        | OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT<br>TELEMETRY_ENABLED optional | -         | SDK init<br>Lambda preset<br>OTLP export<br>forceFlush                                                                                                                                   | 🟢 production-ready | has package tests | certified (0.0.4)<br>@croco/telemetry-sdk-node/TelemetryRuntime<br>node<br>lambda<br>evidence complete                  |

#### Transport

| Package                     | Role / subtype      | Domain            | Adapter                    | Node | Lambda | Workers | Frontend | Required env/config                                                                                              | Peer deps | Features                                                                                                                                                                                             | Maturity            | Package tests     | Certification                                                                                    |
| --------------------------- | ------------------- | ----------------- | -------------------------- | ---- | ------ | ------- | -------- | ---------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------- | ------------------------------------------------------------------------------------------------ |
| `@croco/transports-graphql` | Plugins / transport | GraphQL transport | GraphQL Yoga transport     | yes  | yes    | yes     | -        | none                                                                                                             | -         | GraphQL server<br>resolver execution<br>Problem mapping<br>Workers fetch subpath: prepared query/mutation schemas, nodejs_compat required; subscriptions unsupported; local workerd conformance only | 🟡 beta             | has package tests | not-applicable<br>not required until production-ready or compatibility claim                     |
| `@croco/transports-http`    | Plugins / transport | HTTP transport    | Hono HTTP/Lambda transport | yes  | yes    | -       | -        | CROCO_DIAGNOSTICS_TOKEN optional<br>CROCO_HTTP_DI_VALIDATION optional<br>CROCO_HTTP_SECURITY_VALIDATION optional | -         | REST route execution<br>Lambda adapter<br>operational endpoints<br>diagnostics                                                                                                                       | 🟢 production-ready | has package tests | certified (0.0.4)<br>@croco/transports-http/HttpTransport<br>node<br>lambda<br>evidence complete |

#### Host

| Package                                | Role / subtype | Domain                  | Adapter                                                             | Node | Lambda | Workers | Frontend | Required env/config                                | Peer deps | Features                                                                                                                                                                                                                                                                                                                                                                                                      | Maturity | Package tests     | Certification                                                                |
| -------------------------------------- | -------------- | ----------------------- | ------------------------------------------------------------------- | ---- | ------ | ------- | -------- | -------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------- | ---------------------------------------------------------------------------- |
| `@croco/preset-lambda`                 | Plugins / host | AWS Lambda host         | Lambda invocation lifecycle and build-target compatibility facade   | -    | yes    | -       | -        | AWS Lambda invocation context supplied by platform | -         | invocation host<br>flush boundary<br>ESM build target                                                                                                                                                                                                                                                                                                                                                         | 🟡 beta  | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/preset-cloudflare`             | Plugins / host | Cloudflare Workers host | Workers fetch lifecycle and build-target compatibility facade       | -    | -      | yes     | -        | Cloudflare Worker env object supplied by platform  | -         | fetch lifecycle host<br>runtime context bridge<br>ESM build target<br>alpha env-owned application bindings; no SaaS provider certification<br>native scheduled callback with generated Cron bindings<br>UTC Cron/Wrangler drift validation<br>application-owned execution identity and task timeout fencing<br>alpha native Queue dispatcher and message consumer with opt-in binding and dead-letter redrive | 🟡 beta  | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/transports-cloudflare-workers` | Plugins / host | Cloudflare Workers host | Legacy-named Workers fetch lifecycle adapter                        | -    | -      | yes     | -        | Cloudflare Worker env object supplied by platform  | -         | Worker fetch adapter<br>request context bridge                                                                                                                                                                                                                                                                                                                                                                | 🟡 beta  | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/preset-node`                   | Plugins / host | Node host               | Node process/server lifecycle and build-target compatibility facade | yes  | -      | -       | -        | PORT optional<br>HOST optional                     | -         | server start<br>graceful close<br>dual-format build target                                                                                                                                                                                                                                                                                                                                                    | 🟡 beta  | has package tests | not-applicable<br>not required until production-ready or compatibility claim |

#### Presentation

| Package                            | Role / subtype         | Domain              | Adapter                                               | Node | Lambda | Workers | Frontend | Required env/config                                                                                        | Peer deps                                                                                      | Features                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Maturity     | Package tests     | Certification                                                                |
| ---------------------------------- | ---------------------- | ------------------- | ----------------------------------------------------- | ---- | ------ | ------- | -------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------- | ---------------------------------------------------------------------------- |
| `@croco/admin-react`               | Plugins / presentation | Admin React         | Tenant and cross-domain business workspace primitives | yes  | -      | -       | yes      | none                                                                                                       | react<br>react-dom                                                                             | billing panel contract<br>contract-aware DataTable<br>entitlement status primitives<br>pagination and search adapters<br>usage quota meters<br>provider failure state<br>tenant switcher<br>impersonation banner<br>permission inspector<br>append-only credit operations<br>ledger allocation and reservation evidence<br>audited grant, refund, release, and adjustment controls<br>Tenant 360 source workspace<br>partial-source state and refresh<br>permission-aware action launcher<br>structural extension slots<br>Problem-preserving console failures | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/ui-astryx`                 | Plugins / presentation | Astryx UI           | Croco-aware Astryx React presentation adapter         | yes  | -      | -       | yes      | none                                                                                                       | react<br>react-dom                                                                             | Astryx neutral theme provider<br>application shell<br>Problem recovery display<br>auth and session states<br>prebuilt StyleX CSS consumer path<br>generated Vite SPA smoke                                                                                                                                                                                                                                                                                                                                                                                     | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/frontend-problems`         | Plugins / presentation | Frontend Problems   | Problem-aware client runtime                          | -    | -      | yes     | yes      | none                                                                                                       | -                                                                                              | Problem Details parsing<br>Problem-aware fetch results<br>declared Problem unions<br>form Problem mapping                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/frontend-react`            | Plugins / presentation | Frontend React      | React integration helpers                             | yes  | -      | -       | yes      | none                                                                                                       | @apollo/client<br>@croco/meta-vite<br>graphql<br>react<br>react-dom<br>rxjs                    | React bindings<br>meta-vite integration<br>browser hydration smoke<br>page data hydration flow<br>generated meta-vite fullstack smoke<br>auth gate primitives<br>tenant and entitlement bridge                                                                                                                                                                                                                                                                                                                                                                 | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/frontend-cloudflare`       | Plugins / presentation | Frontend SSR        | Cloudflare SSR handler                                | -    | -      | yes     | -        | API_WORKER binding optional<br>ASSETS binding optional                                                     | -                                                                                              | Worker SSR request handling<br>service binding API routing<br>ASSETS fallback<br>streaming Response preservation<br>RuntimeContext env propagation<br>generated Worker smoke                                                                                                                                                                                                                                                                                                                                                                                   | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/frontend-vite`             | Tooling / build-target | Frontend Vite       | Vite integration helpers                              | yes  | -      | yes     | yes      | none                                                                                                       | @cloudflare/vite-plugin<br>vite                                                                | Vite config helpers<br>Cloudflare Vite compatibility<br>optional Cloudflare peer diagnostics<br>SPA browser build smoke<br>meta-vite generated build smoke                                                                                                                                                                                                                                                                                                                                                                                                     | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/meta-vite`                 | Tooling / build-target | Frontend routing    | Meta Vite runtime                                     | yes  | yes    | yes     | yes      | optional Redis-compatible ISR adapter config<br>Worker-safe IsrCacheStore required for durable Workers ISR | @vitejs/plugin-rsc<br>ioredis<br>react<br>react-dom<br>react-server-dom-webpack<br>vite<br>zod | route registry<br>server actions<br>SSR/RSC streaming<br>ISR v1 exact-key TTL<br>Node/Lambda durable ISR smoke<br>Workers ISR boundary smoke<br>generated page/API/action/ISR smoke                                                                                                                                                                                                                                                                                                                                                                            | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/notifications-react-email` | Plugins / presentation | Notifications       | React Email renderer                                  | yes  | yes    | -       | -        | none                                                                                                       | @react-email/render<br>react<br>react-dom                                                      | typed email content<br>HTML rendering<br>plain-text fallback<br>deterministic fixture previews<br>redacted rendering Problems                                                                                                                                                                                                                                                                                                                                                                                                                                  | 🔴 alpha/WIP | has package tests | not-applicable<br>not required until production-ready or compatibility claim |
| `@croco/presentation-preset`       | Profiles / composition | Presentation preset | Backend/frontend preset composition                   | yes  | yes    | yes     | yes      | none                                                                                                       | -                                                                                              | preset composition<br>contract wiring<br>generated app support<br>output contract validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 🟡 beta      | has package tests | not-applicable<br>not required until production-ready or compatibility claim |

### 🟢 production-ready

| 패키지                      | 그룹        | 디렉터리                      | 문서               |
| --------------------------- | ----------- | ----------------------------- | ------------------ |
| `@croco/dataloader-core`    | Core        | `packages/dataloader-core`    | README, API, tests |
| `@croco/events-core`        | Core        | `packages/events-core`        | README, API, tests |
| `@croco/framework-context`  | Core        | `packages/framework-context`  | README, API, tests |
| `@croco/problems-core`      | Core        | `packages/problems-core`      | README, API, tests |
| `@croco/repository-core`    | Core        | `packages/repository-core`    | README, API, tests |
| `@croco/retry-core`         | Core        | `packages/retry-core`         | README, API, tests |
| `@croco/tx-core`            | Core        | `packages/tx-core`            | README, API, tests |
| `@croco/tx-drizzle`         | Core        | `packages/tx-drizzle`         | README, API, tests |
| `@croco/ai-usage`           | Domain      | `packages/ai-usage`           | README, API, tests |
| `@croco/audit-core`         | Domain      | `packages/audit-core`         | README, API, tests |
| `@croco/auth-core`          | Domain      | `packages/auth-core`          | README, API, tests |
| `@croco/billing-core`       | Domain      | `packages/billing-core`       | README, API, tests |
| `@croco/invitation-core`    | Domain      | `packages/invitation-core`    | README, API, tests |
| `@croco/membership-core`    | Domain      | `packages/membership-core`    | README, API, tests |
| `@croco/metering-core`      | Domain      | `packages/metering-core`      | README, API, tests |
| `@croco/metrics-core`       | Domain      | `packages/metrics-core`       | README, API, tests |
| `@croco/ratelimit-core`     | Domain      | `packages/ratelimit-core`     | README, API, tests |
| `@croco/search-core`        | Domain      | `packages/search-core`        | README, API, tests |
| `@croco/telemetry-api`      | Integration | `packages/telemetry-api`      | README, API, tests |
| `@croco/telemetry-sdk-node` | Integration | `packages/telemetry-sdk-node` | README, API, tests |
| `@croco/protocols-rest`     | Protocol    | `packages/protocols-rest`     | README, API, tests |
| `@croco/migration-runner`   | Tooling     | `packages/migration-runner`   | README, API, tests |
| `@croco/transports-http`    | Transport   | `packages/transports-http`    | README, API, tests |

### 🟡 beta

| 패키지                                 | 그룹         | 디렉터리                                 | 문서               |
| -------------------------------------- | ------------ | ---------------------------------------- | ------------------ |
| `@croco/framework-preset`              | Build Target | `packages/framework-preset`              | README, API, tests |
| `@croco/cache-core`                    | Core         | `packages/cache-core`                    | README, API, tests |
| `@croco/diagnostics-core`              | Core         | `packages/diagnostics-core`              | README, API, tests |
| `@croco/events-inmemory`               | Core         | `packages/events-inmemory`               | README, API, tests |
| `@croco/events-tx`                     | Core         | `packages/events-tx`                     | README, API, tests |
| `@croco/framework-config`              | Core         | `packages/framework-config`              | README, API, tests |
| `@croco/framework-logger`              | Core         | `packages/framework-logger`              | README, API, tests |
| `@croco/framework-module`              | Core         | `packages/framework-module`              | README, API, tests |
| `@croco/framework-routes`              | Core         | `packages/framework-routes`              | README, API, tests |
| `@croco/gid-core`                      | Core         | `packages/gid-core`                      | README, API, tests |
| `@croco/health-core`                   | Core         | `packages/health-core`                   | README, API, tests |
| `@croco/idempotency-core`              | Core         | `packages/idempotency-core`              | README, API, tests |
| `@croco/outbox-core`                   | Core         | `packages/outbox-core`                   | README, API, tests |
| `@croco/pagination-core`               | Core         | `packages/pagination-core`               | README, API, tests |
| `@croco/tenant-core`                   | Core         | `packages/tenant-core`                   | README, API, tests |
| `@croco/webhooks-core`                 | Core         | `packages/webhooks-core`                 | README, API, tests |
| `@croco/access-core`                   | Domain       | `packages/access-core`                   | README, API, tests |
| `@croco/admin-core`                    | Domain       | `packages/admin-core`                    | README, API, tests |
| `@croco/admin-ops`                     | Domain       | `packages/admin-ops`                     | README, API, tests |
| `@croco/analytics-core`                | Domain       | `packages/analytics-core`                | README, API, tests |
| `@croco/batch-core`                    | Domain       | `packages/batch-core`                    | README, API, tests |
| `@croco/customer-health-core`          | Domain       | `packages/customer-health-core`          | README, API, tests |
| `@croco/engagement-core`               | Domain       | `packages/engagement-core`               | README, API, tests |
| `@croco/entitlements-core`             | Domain       | `packages/entitlements-core`             | README, API, tests |
| `@croco/execution-core`                | Domain       | `packages/execution-core`                | README, API, tests |
| `@croco/features-core`                 | Domain       | `packages/features-core`                 | README, API, tests |
| `@croco/governance-core`               | Domain       | `packages/governance-core`               | README, API, tests |
| `@croco/impersonation-core`            | Domain       | `packages/impersonation-core`            | README, API, tests |
| `@croco/lifecycle-core`                | Domain       | `packages/lifecycle-core`                | README, API, tests |
| `@croco/notifications-core`            | Domain       | `packages/notifications-core`            | README, API, tests |
| `@croco/onboarding-core`               | Domain       | `packages/onboarding-core`               | README, API, tests |
| `@croco/storage-core`                  | Domain       | `packages/storage-core`                  | README, API, tests |
| `@croco/tasks-core`                    | Domain       | `packages/tasks-core`                    | README, API, tests |
| `@croco/triggers-core`                 | Domain       | `packages/triggers-core`                 | README, API, tests |
| `@croco/workflow-core`                 | Domain       | `packages/workflow-core`                 | README, API, tests |
| `@croco/preset-cloudflare`             | Host         | `packages/preset-cloudflare`             | README, API, tests |
| `@croco/preset-lambda`                 | Host         | `packages/preset-lambda`                 | README, API, tests |
| `@croco/preset-node`                   | Host         | `packages/preset-node`                   | README, API, tests |
| `@croco/transports-cloudflare-workers` | Host         | `packages/transports-cloudflare-workers` | README, API, tests |
| `@croco/analytics-posthog`             | Integration  | `packages/analytics-posthog`             | README, API, tests |
| `@croco/features-posthog`              | Integration  | `packages/features-posthog`              | README, API, tests |
| `@croco/integrations-posthog`          | Integration  | `packages/integrations-posthog`          | README, API, tests |
| `@croco/frontend-cloudflare`           | Presentation | `packages/frontend-cloudflare`           | README, API, tests |
| `@croco/frontend-react`                | Presentation | `packages/frontend-react`                | README, API, tests |
| `@croco/frontend-vite`                 | Presentation | `packages/frontend-vite`                 | README, API, tests |
| `@croco/meta-vite`                     | Presentation | `packages/meta-vite`                     | README, API, tests |
| `@croco/presentation-preset`           | Presentation | `packages/presentation-preset`           | README, API, tests |
| `@croco/ui-astryx`                     | Presentation | `packages/ui-astryx`                     | README, API, tests |
| `@croco/openapi-spec`                  | Protocol     | `packages/openapi-spec`                  | README, API, tests |
| `@croco/protocol-codegen`              | Protocol     | `packages/protocol-codegen`              | README, API, tests |
| `@croco/protocols-core`                | Protocol     | `packages/protocols-core`                | README, API, tests |
| `@croco/protocols-graphql`             | Protocol     | `packages/protocols-graphql`             | README, API, tests |
| `@croco/protocols-trpc`                | Protocol     | `packages/protocols-trpc`                | README, API, tests |
| `@croco/rpc-codegen`                   | Protocol     | `packages/rpc-codegen`                   | README, API, tests |
| `@croco/access-drizzle`                | Provider     | `packages/access-drizzle`                | README, API, tests |
| `@croco/audit-drizzle`                 | Provider     | `packages/audit-drizzle`                 | README, API, tests |
| `@croco/auth-drizzle`                  | Provider     | `packages/auth-drizzle`                  | README, API, tests |
| `@croco/billing-polar`                 | Provider     | `packages/billing-polar`                 | README, API, tests |
| `@croco/customer-health-drizzle`       | Provider     | `packages/customer-health-drizzle`       | README, API, tests |
| `@croco/entitlements-drizzle`          | Provider     | `packages/entitlements-drizzle`          | README, API, tests |
| `@croco/execution-drizzle`             | Provider     | `packages/execution-drizzle`             | README, API, tests |
| `@croco/invitation-drizzle`            | Provider     | `packages/invitation-drizzle`            | README, API, tests |
| `@croco/membership-drizzle`            | Provider     | `packages/membership-drizzle`            | README, API, tests |
| `@croco/metering-drizzle`              | Provider     | `packages/metering-drizzle`              | README, API, tests |
| `@croco/metrics-billing`               | Provider     | `packages/metrics-billing`               | README, API, tests |
| `@croco/onboarding-drizzle`            | Provider     | `packages/onboarding-drizzle`            | README, API, tests |
| `@croco/search-drizzle`                | Provider     | `packages/search-drizzle`                | README, API, tests |
| `@croco/search-meilisearch`            | Provider     | `packages/search-meilisearch`            | README, API, tests |
| `@croco/storage-cloudinary`            | Provider     | `packages/storage-cloudinary`            | README, API, tests |
| `@croco/storage-r2`                    | Provider     | `packages/storage-r2`                    | README, API, tests |
| `@croco/warehouse-postgres`            | Provider     | `packages/warehouse-postgres`            | README, API, tests |
| `@croco/architecture-policy`           | Tooling      | `packages/architecture-policy`           | README, API, tests |
| `@croco/cli`                           | Tooling      | `packages/cli`                           | README, API, tests |
| `create-croco-app`                     | Tooling      | `packages/create-croco-app`              | README, API, tests |
| `@croco/esbuild-plugin`                | Tooling      | `packages/esbuild-plugin`                | README, API, tests |
| `@croco/testing`                       | Tooling      | `packages/testing`                       | README, API, tests |
| `@croco/testing-resources`             | Tooling      | `packages/testing-resources`             | README, API, tests |
| `@croco/transports-graphql`            | Transport    | `packages/transports-graphql`            | README, API, tests |

### 🔴 alpha/WIP

| 패키지                             | 그룹         | 디렉터리                             | 문서               |
| ---------------------------------- | ------------ | ------------------------------------ | ------------------ |
| `@croco/cohort-core`               | Domain       | `packages/cohort-core`               | README, API, tests |
| `@croco/credits-core`              | Domain       | `packages/credits-core`              | README, API, tests |
| `@croco/etl-core`                  | Domain       | `packages/etl-core`                  | README, API, tests |
| `@croco/experience-core`           | Domain       | `packages/experience-core`           | README, API, tests |
| `@croco/gamification-core`         | Domain       | `packages/gamification-core`         | README, API, tests |
| `@croco/promotions-core`           | Domain       | `packages/promotions-core`           | README, API, tests |
| `@croco/referral-core`             | Domain       | `packages/referral-core`             | README, API, tests |
| `@croco/research-core`             | Domain       | `packages/research-core`             | README, API, tests |
| `@croco/seo-core`                  | Domain       | `packages/seo-core`                  | README, API, tests |
| `@croco/warehouse-core`            | Domain       | `packages/warehouse-core`            | README, API, tests |
| `@croco/etl-events-tx`             | Integration  | `packages/etl-events-tx`             | README, API, tests |
| `@croco/admin-react`               | Presentation | `packages/admin-react`               | README, API, tests |
| `@croco/frontend-problems`         | Presentation | `packages/frontend-problems`         | README, API, tests |
| `@croco/notifications-react-email` | Presentation | `packages/notifications-react-email` | README, API, tests |
| `@croco/admin-generated`           | Protocol     | `packages/admin-generated`           | README, API, tests |
| `@croco/admin-postgres`            | Provider     | `packages/admin-postgres`            | README, API, tests |
| `@croco/analytics-drizzle`         | Provider     | `packages/analytics-drizzle`         | README, API, tests |
| `@croco/auth-better-auth`          | Provider     | `packages/auth-better-auth`          | README, API, tests |
| `@croco/auth-clerk`                | Provider     | `packages/auth-clerk`                | README, API, tests |
| `@croco/batch-qstash`              | Provider     | `packages/batch-qstash`              | README, API, tests |
| `@croco/billing-drizzle`           | Provider     | `packages/billing-drizzle`           | README, API, tests |
| `@croco/cohort-drizzle`            | Provider     | `packages/cohort-drizzle`            | README, API, tests |
| `@croco/credits-drizzle`           | Provider     | `packages/credits-drizzle`           | README, API, tests |
| `@croco/engagement-drizzle`        | Provider     | `packages/engagement-drizzle`        | README, API, tests |
| `@croco/experience-drizzle`        | Provider     | `packages/experience-drizzle`        | README, API, tests |
| `@croco/features-drizzle`          | Provider     | `packages/features-drizzle`          | README, API, tests |
| `@croco/gamification-drizzle`      | Provider     | `packages/gamification-drizzle`      | README, API, tests |
| `@croco/lifecycle-drizzle`         | Provider     | `packages/lifecycle-drizzle`         | README, API, tests |
| `@croco/metering-upstash`          | Provider     | `packages/metering-upstash`          | README, API, tests |
| `@croco/notifications-fcm`         | Provider     | `packages/notifications-fcm`         | README, API, tests |
| `@croco/notifications-resend`      | Provider     | `packages/notifications-resend`      | README, API, tests |
| `@croco/promotions-drizzle`        | Provider     | `packages/promotions-drizzle`        | README, API, tests |
| `@croco/ratelimit-upstash`         | Provider     | `packages/ratelimit-upstash`         | README, API, tests |
| `@croco/referral-drizzle`          | Provider     | `packages/referral-drizzle`          | README, API, tests |
| `@croco/research-drizzle`          | Provider     | `packages/research-drizzle`          | README, API, tests |
| `@croco/storage-cloudflare`        | Provider     | `packages/storage-cloudflare`        | README, API, tests |
| `@croco/storage-s3`                | Provider     | `packages/storage-s3`                | README, API, tests |
| `@croco/tasks-qstash`              | Provider     | `packages/tasks-qstash`              | README, API, tests |
| `@croco/tasks-sqs`                 | Provider     | `packages/tasks-sqs`                 | README, API, tests |
| `@croco/triggers-qstash`           | Provider     | `packages/triggers-qstash`           | README, API, tests |
| `@croco/warehouse-tooling`         | Tooling      | `packages/warehouse-tooling`         | README, API, tests |

### Documentation Gate

- `pnpm docs:catalog:check`는 README 카탈로그, extension matrix reference 문서, 문서 커버리지 리포트 drift를 검증합니다.
- 신규 public package는 `docs/package-catalog.json`에 그룹/성숙도 metadata가 있어야 합니다.
- 신규 public package의 README, API docs, tests 누락은 `docs/package-docs-baseline.json`에 없는 한 실패합니다.
- production-ready package의 API docs 누락은 legacy baseline으로 숨길 수 없고, 생성하거나 짧은 사유가 있는 `temporaryProductionApiDocExceptions`에만 임시로 둘 수 있습니다.

<!-- CROCO:PACKAGE-CATALOG:END -->

---

## 🛠 개발 환경

### 코드 품질 도구

- **Oxlint / Oxfmt**: root quality gate와 pre-commit hook에서 lint와 format을 확인합니다.
- **TypeScript**: 엄격 모드 + 데코레이터 지원
- **Vitest / Turbo**: package test와 repo-wide task orchestration을 담당합니다.
- **Catalog / release drift gates**: README package catalog, first-success docs, release docs, package manifests, public API, static misuse를 checked scripts로 검증합니다.

### 주요 명령어

```bash
pnpm install          # 의존성 설치
pnpm build            # turbo build
pnpm lint             # turbo lint
pnpm lint:types       # 패키지 소스 type-aware lint (pnpm build 이후 실행)
pnpm format           # oxfmt write
pnpm check            # repository policy, docs/catalog/release drift, lint, format, static gates
pnpm docs:catalog:check      # README package catalog and package docs drift
pnpm first-success:verify    # README, getting-started, examples, and first-success command drift
pnpm release-docs:check      # release guide and Changesets config drift
pnpm release:spine-evidence  # consolidated release spine evidence gate
pnpm test             # 테스트 실행
pnpm typecheck        # tsrs 타입 검사 (Compiler API·빌드는 TypeScript 6 유지)
```

### Git Hooks (Lefthook)

- **Pre-commit**: oxlint/oxfmt 자동 수정
- **Pre-push**: auto-changeset, 테스트, 타입 검사

---

## 🚢 배포와 릴리스

Node, Lambda, Cloudflare Workers의 Host·Transport 경계와 runtime별 제약은
[Deployment Recipes](packages/docs/src/content/docs/en/guides/deployment-recipes.mdx)와
[Runtime Contract](packages/docs/src/content/docs/en/guides/runtime-contract.mdx)를 따릅니다. 패키지 버전과 npm 배포는
[RELEASING.md](RELEASING.md)의 Changesets 절차로만 진행합니다.

---

## 🤝 기여하기

기여 방법, 개발 환경 설정, 코드 스타일, Git 워크플로우는 [CONTRIBUTING.md](./CONTRIBUTING.md)를 참고하세요.

---

## 📄 라이선스

Apache License 2.0. Copyright (c) 2026 Croco Team.
