# @croco/frontend-react

> Croco Presentation adapter — Host 생명주기, Transport 프로토콜 실행, Build Target 산출물 계약과 독립적으로 조합됩니다.

React 앱에서 Croco의 SSR 기능을 사용하기 위한 유틸리티 패키지입니다.

이 패키지는 React 앱에서 `@croco/meta-vite`와 함께 Croco의 SSR 데이터 전송 기능을 사용하기 위한 훅과 설정 함수를 제공합니다.
또한 generated client나 앱별 auth provider가 반환한 세션, 테넌트, 권한, 엔터틀먼트 상태를
React에서 명시적으로 표현하는 provider-neutral bridge를 제공합니다.

## 런타임 증거

이 패키지의 beta runtime claim은 package test와 generated-app smoke가 함께 검증합니다.

- `pnpm --filter @croco/frontend-react test`는 `PageDataProvider`, page data access hooks, `usePageMeta`,
  auth bridge, Problem UI primitive를 React render path에서 검증합니다.
- `pnpm create-croco-app:smoke meta-vite-web meta-vite-fullstack-workers`는 generated
  meta-vite 앱에서 `PageDataProvider`/required page data 흐름, meta 전달, hydration root,
  그리고 Cloudflare Worker fullstack smoke를 검증합니다.
- API reference는 `packages/docs/src/content/docs/api/frontend-react/`에서 생성됩니다.

## 설치

```bash
pnpm add @croco/frontend-react
```

## 사용법

### 페이지 설정

각 페이지의 meta-vite route 또는 generated page config에서 기본 설정을 사용합니다:

```typescript
// pages/index/route.ts
import { createCrocoPageConfig } from "@croco/frontend-react";

export default createCrocoPageConfig({ mode: "ssr", path: "/" });
```

### 데이터 전송

페이지 데이터를 전송하려면 `+data.ts`에서 함수를 정의합니다:

```typescript
// pages/index/+data.ts
import { type CrocoDataFn } from "@croco/frontend-react";

export const data: CrocoDataFn<{ message: string }> = async () => {
  return {
    message: "Hello from SSR!",
  };
};
```

### React에서 데이터 사용

`usePageData` 훅은 provider 또는 data가 없는 상태를 `undefined`로 드러냅니다:

```typescript
// pages/index/+Page.tsx
import { usePageData } from '@croco/frontend-react';

export default function Page() {
  const data = usePageData<{ message: string }>();

  if (!data) {
    return <div role="alert">Page data unavailable</div>;
  }

  return <div>{data.message}</div>;
}
```

SSR/hydration 경계에서 data가 반드시 있어야 하는 컴포넌트는 `useRequiredPageData`를 사용합니다.
누락 시 `PageDataUnavailableProblem`이 provider와 data 설정을 확인하라는 복구 메시지와 함께 발생합니다:

```typescript
import { useRequiredPageData } from '@croco/frontend-react';

export default function Page() {
  const data = useRequiredPageData<{ message: string }>();

  return <div>{data.message}</div>;
}
```

신뢰할 수 없는 hydration payload는 schema library와 구조적으로 호환되는 parser를 전달해 검증합니다.
data가 없으면 parser를 호출하지 않고 `undefined`를 반환하며, parser가 던진 validation failure는 그대로 전파합니다:

```typescript
import { useParsedPageData } from '@croco/frontend-react';

declare const pageDataSchema: {
  parse(input: unknown): { message: string };
};

export default function ParsedPage() {
  const data = useParsedPageData(pageDataSchema);

  if (!data) {
    return <div role="alert">Page data unavailable</div>;
  }

  return <div>{data.message}</div>;
}
```

### meta-vite profile assumptions

`@croco/frontend-react`의 SSR 데이터 훅은 `@croco/meta-vite`가 렌더링한 React 페이지에서
`PageDataProvider`로 전달된 page context를 읽는 경계만 담당합니다. Route registration,
`RenderServer`, Vite plugin, Cloudflare Worker/Lambda adapter wiring은 generated profile 또는
앱의 `@croco/meta-vite` 설정이 소유합니다.

현재 package/runtime evidence는 아래 profile을 기준으로 합니다:

- package test: `pnpm --filter @croco/frontend-react test`
  - optional/required/parsed page data hooks와 `usePageMeta`가 React render path에서 page data와 meta를
    노출하는지 검증합니다.
  - `createCrocoPageConfig`가 `@croco/meta-vite`의 mode, path, head, 초 단위 revalidate 계약을
    route registration 경계까지 손실 없이 전달하는지 검증합니다.
- generated fullstack smoke: `CROCO_GENERATED_SMOKE_CASES=meta-vite-fullstack-workers pnpm create-croco-app:smoke`
  - `ddd-vike-fullstack` compatibility preset name과 `--frontend-deploy cloudflare-meta-vite`
    generated profile에서 `@croco/meta-vite` page/API/action/ISR smoke를 실행합니다.
    해당 preset 이름은 legacy 호환성 이름이며, 현재 SSR/RSC runtime은 `@croco/meta-vite`입니다.
  - `react-dom/server` + `react-dom/client` + generated DOM harness로 browser hydration을 검증하고,
    `PageDataProvider`로 전달된 page data가 hydration 후 DOM에 남는지 확인합니다.
  - stale server markup과 client page data mismatch가 `onRecoverableError`로 드러나는지 검증해,
    client-side hydration failure를 성공처럼 처리하지 않습니다.

Unsupported states:

- `PageDataProvider` 없이 `usePageData<T>()` 또는 `useParsedPageData(parser)`를 호출하면 `undefined`를
  반환합니다. `useRequiredPageData<T>()`는 `PageDataUnavailableProblem`을 던집니다. 앱은 누락 상태를
  성공 data payload로 취급하지 않아야 합니다.
- 이 패키지는 직접 DOM을 만들거나 `hydrateRoot`를 호출하지 않습니다. Browser hydration bootstrap은
  generated app entrypoint 또는 앱별 `@croco/meta-vite` runtime wiring에서 소유해야 합니다.
- `createCrocoPageConfig`는 `path`를 canonical route config에 포함합니다. 이 config를
  `@croco/meta-vite` `defineRoute()` 또는 generated route manifest 입력에 그대로 결합해야 합니다.
- 검증된 generated profile 밖에서 custom Vite/React adapter를 조합하는 경우, 동일한 hydration
  mismatch visibility check를 앱 smoke에 추가한 뒤 runtime claim을 확장해야 합니다.

### Auth / entitlement bridge

generated client나 앱 provider에서 읽은 상태를 `CrocoAuthBridgeProvider`에 전달하면
권한/엔터틀먼트 gate가 loading, allowed, denied, unauthenticated, unavailable 상태를
성공 렌더링과 분리합니다.

```typescript
import {
  CrocoAuthBridgeProvider,
  RequireEntitlement,
  RequirePermission,
  createFrontendAuthBridgeState,
} from "@croco/frontend-react";

async function loadBridgeState() {
  const [session, tenant, permissions, entitlements] = await Promise.all([
    generatedClient.auth.session(),
    generatedClient.tenant.current(),
    generatedClient.access.permissions(["billing:read"]),
    generatedClient.entitlements.check(["billing.pro"]),
  ]);

  return createFrontendAuthBridgeState({
    session,
    tenant,
    permissions,
    entitlements,
    providerName: "generated-client",
  });
}

export function BillingRoute({ bridgeState }: { bridgeState: Awaited<ReturnType<typeof loadBridgeState>> }) {
  return (
    <CrocoAuthBridgeProvider value={bridgeState}>
      <RequirePermission permissions="billing:read" tenantRequired>
        <RequireEntitlement entitlements="billing.pro">
          <BillingDashboard />
        </RequireEntitlement>
      </RequirePermission>
    </CrocoAuthBridgeProvider>
  );
}
```

Denied and unavailable states preserve Croco Problem Details plus optional recovery actions,
so apps can show sign-in, request-access, or retry actions without treating unknown state as success.

### Problem UI primitives

Croco Problem Details can be rendered without collapsing diagnostic evidence into a generic string.
`ProblemPanel` displays the RFC 7807 fields and typed recovery actions, `ProblemBoundary`
normalizes thrown Croco Problems, client errors carrying `error.problem`, unknown thrown values,
and external `Error` objects, and
`ProblemToastAdapter` maps the same model to provider-specific toast libraries.

```typescript
import type { ReactNode } from "react";
import type { ProblemDetails } from "@croco/problems-core";
import {
  ProblemBoundary,
  ProblemPanel,
  type ProblemRecoveryAction,
} from "@croco/frontend-react";

declare function refetch(): Promise<void>;

const recoveryActions: readonly ProblemRecoveryAction[] = [
  { id: "retry", kind: "retry", label: "Retry", onRecover: () => refetch() },
  { href: "/support", id: "support", kind: "contactSupport", label: "Contact support" },
];

export function ProblemState({ problem }: { problem: ProblemDetails }) {
  return <ProblemPanel problem={problem} recoveryActions={recoveryActions} />;
}

export function AppBoundary({ children }: { children: ReactNode }) {
  return (
    <ProblemBoundary recoveryActions={recoveryActions}>
      {children}
    </ProblemBoundary>
  );
}
```

## API

### `createCrocoPageConfig(options?)`

meta-vite page route의 canonical config를 생성합니다. 반환값은 `defineRoute()` 입력과 직접 결합할 수 있으며,
ISR 재검증 시간은 `revalidateSeconds`로 받아 meta-vite의 초 단위 `revalidate`에 그대로 전달합니다.

**옵션:**

- `mode?: "ssr" | "ssg" | "isr" | "rsc"` - render mode (재검증 주기가 있으면 `"isr"`, 없으면 `"ssr"`; 명시한 mode가 우선)
- `path?: string` - route path
- `head?: () => HeadMetadata` - title, description, OpenGraph title, canonical URL metadata
- `revalidateSeconds?: number` - ISR 재검증 주기(초)

기존 `ssr` boolean과 밀리초 단위 `revalidate` 입력은 deprecated입니다. 재검증 주기 없이 사용하는
`ssr: false`는 `mode: "ssg"`로,
`revalidate: 60_000`은 `revalidateSeconds: 60`으로 이전하세요. Deprecated 입력은 canonical 입력과 함께
사용할 수 없으며, helper는 밀리초 값을 초로 한 번 변환한 뒤 반환합니다. `revalidate`가 있으면
`ssr` 값과 관계없이 `"isr"` 모드를 사용합니다.

**반환값:**

```typescript
{
  path?: string;
  mode: "ssr" | "ssg" | "isr" | "rsc";
  head?: () => {
    title?: string;
    description?: string;
    ogTitle?: string;
    canonical?: string;
  };
  revalidate?: number;
}
```

### `usePageData<T>()`

`PageDataProvider`로 전달된 SSR page data에 선택적으로 접근합니다. 이 훅은 payload를 검증하지 않습니다.

**제네릭:**

- `T` - 페이지 데이터 타입 (기본값: `unknown`)

**반환값:** `T | undefined`

### `useRequiredPageData<T>()`

provider의 `data`가 반드시 존재해야 하는 SSR/hydration 경계에서 사용합니다. data가 없으면
`PageDataUnavailableProblem`을 던지고, 있으면 `T`로 반환합니다. 이 훅은 payload를 검증하지 않습니다.

**반환값:** `T`

### `useParsedPageData<T>(parser)`

`{ parse(input: unknown): T }` 구조의 parser로 page data를 검증합니다. data가 있을 때만 parser를 호출하고,
validation failure를 변환하거나 숨기지 않습니다.

**반환값:** `T | undefined`

### `useSessionGate(requirements?)`

현재 bridge 상태를 session gate union으로 평가합니다. 반환 상태는
`loading`, `allowed`, `denied`, `unauthenticated`, `unavailable` 중 하나입니다.
permission, entitlement, tenant requirement가 없는 session-only gate는 optional tenant provider의
loading/unavailable 상태와 독립적으로 평가됩니다. tenant-dependent requirement는 기존 tenant 상태를 계속 반영합니다.

### `useTenant()`

현재 tenant 상태를 `loading`, `available`, `missing`, `unavailable` union으로 반환합니다.

### `useEntitlements(entitlements, options?)`

요청된 엔터틀먼트 키를 gate union으로 평가합니다. provider failure와 denied Problem Details를
그대로 보존합니다.
인자 없이 호출하면 현재 provider가 전달한 raw entitlement state를 반환합니다.

### `ProblemPanel({ problem, recoveryActions, renderProblem })`

`ProblemDetails`의 `code`, `title`, `detail`, `status`, `instance`를 접근 가능한 패널로 렌더링합니다.
`renderProblem`과 `renderRecoveryAction`은 원본 `ProblemDetails`와 `ProblemRecoveryAction`을 그대로 받아
앱별 UI로 대체할 수 있습니다.

### `ProblemBoundary`

React 자식 트리에서 던져진 Croco Problem, plain Problem Details, `error.problem`에
Problem Details를 담은 클라이언트 오류, 외부 `Error`, unknown 값을
`ProblemDetails`로 정규화하고 fallback 또는 `ProblemPanel`로 렌더링합니다.

### `ProblemToastAdapter`

toast 라이브러리에 넘길 수 있는 `{ title, description, code, status, problem, recoveryActions }`
payload를 생성합니다.

## 타입

### `CrocoPageContext`

페이지 컨텍스트 타입입니다.

```typescript
export type CrocoPageContext = {
  urlOriginal: string;
  data?: unknown;
  title?: string;
  description?: string;
  env?: Record<string, unknown>;
};
```

### `CrocoDataFn<T>`

페이지 데이터 전송 함수 타입입니다.

```typescript
export type CrocoDataFn<T = unknown> = (pageContext: CrocoPageContext) => Promise<T> | T;
```

### `FrontendAuthBridgeState`

```typescript
export type FrontendAuthBridgeState = {
  session: FrontendSessionState;
  tenant: FrontendTenantState;
  permissions: FrontendPermissionState;
  entitlements: FrontendEntitlementState;
};
```

## 라이선스

Apache-2.0

### Owner reminder controls

`ReminderSettingsForm` loads an owner-scoped `ReminderSettingsSource`, previews the
next occurrence on the server, then creates or updates an explicit schedule.
`SnoozeControl` accepts a UTC timestamp for a one-shot snooze. Cancellation stops
future occurrences; messages already accepted cannot be recalled. Change
`scopeKey` when the authenticated owner changes. The server must derive identity,
authorize every request, enforce version checks, and return decoded `Date` values.
Partial history and failed mutations require reload before further writes.

## Saved items without an ExperienceSlot

`SavedItems` and `ContinueCard` consume the server's `SavedIntentPage` in its policy-selected
order. Their controlled state explicitly represents loading, empty, ready, partial, denied,
and error. One page is rendered at a time; `onNextPage` requests the supplied bounded server
offset. `onRemove`, `onComplete`, and `onPin` receive the intent including its current revision.
Use that revision and an idempotency key for each server command, then reload the page.
Failed actions require a reload before another mutation; unavailable candidates mask their
labels and disable continuation.

`onContinue` must call the authenticated server's `resolveIntent` immediately before navigating.
The components deliberately emit no cached `safeUrl` anchor. The destination must also enforce
its own current authorization. Keep server responses uncached and bind scope/subject to the
verified server session, never client request fields. See the executable
[Saved reports example](../../examples/saved-intents/README.md), which uses the same service for
customer components and operator policy editing.

### Cancellation flow

`CancellationFlow` renders an independent subscription cancellation surface. Supply a server-created `CancellationSession` in `state: { kind: "ready", session }`, route `onDecide` to authenticated `CancellationService.decide`, and use `onRefresh` to reconcile the existing command or load fresh authoritative terms. Wire `onDisplayed` to `markDisplayed` for display evidence. Client validation uses the same `@croco/billing-core/cancellation` validator as the server; server authorization and current-state admission remain required.

The direct cancellation confirmation precedes optional reasons and retention choices. Skipping a reason and declining offers return keyboard focus to that button. Declined offers stay hidden across session refreshes in the mounted flow. Unsupported choices are disabled. Pending or failed optional display recording does not block direct cancellation, declining offers or refreshing current state. Keep/offer decisions still wait for display recording, and a failed display is reported without claiming exposure. A late display completion does not resubmit a decision. Expired/conflicting terms require a refresh; an unknown submission outcome locks further decisions until refresh. Command acceptance, scheduled cancellation, ended access and refund confirmation are shown separately. The host must return the authoritative session after decisions and reconciliation and must never create a replacement command to recover an unknown result.

`collectAcquisitionContext` from `@croco/frontend-react/acquisition` is an opt-in first-party helper.
Pass the pure analytics parser, an application-approved clean path, an address replacement callback and
a server POST callback. With collection disabled it reads or transmits nothing. When enabled it clears
the address query and fragment before sending sanitized context, including when parsing fails. It does
not create persistent browser IDs or fingerprint devices. The server must revalidate input and derive
scope/identity from authenticated state. Rotate the server anonymous session on logout or principal
changes, and disable raw URL logging/caching in upstream infrastructure before serving the page.

## ExperimentRegion

`ExperimentRegion` renders a browser-safe frozen delivery decision from
`@croco/features-core` without allocating or choosing a variant in the browser. Supply the same
admitted decision for SSR and hydration, a `renderVariant` function, fallback UI, and a `report`
callback that sends only the opaque receipt, display instance id and occurrence time to your server.
The server authenticates the request and calls `ExperimentDeliveryBridge.expose`.

A mounted display reports only after at least 50% intersection while the document is visible.
Server rendering, prefetch, a hidden region and an aborted admission do not count as exposure.
The same mounted display retains its instance id for retransmission; remount for a distinct display.
Observation failure calls `onObservationError`, keeps the delivered UI, and never replays a business
command. A later visibility event can retry with the same display id. No IntersectionObserver means
no automatic exposure, rather than assuming a mount was visible.

The host owns `scopeKey` and `activeScopeKey`, opaque session generations. Change the active key
monotonically on login/logout/tenant change, without reusing a former generation. An obsolete
snapshot immediately renders fallback and cancels in-flight admission. Feed speculative navigation
decisions with an `admit(receipt, signal)` callback; only a server response preserving delivery,
region, revisions, variant and value can become visible. Every reused cached decision needs fresh
server admission. Already admitted initial hydration preserves the server UI and does not imply a
new admission on every rerender. See the experiment-runtime delivery example for the complete
private SSR/Node Flight → hydration → interaction → exposure path.

## Opt-in Apollo SSR

`@croco/frontend-react/apollo` provides `createApolloSession` with a native Apollo 4 client/cache,
explicit client/server cache ownership and native hydration, fixed trusted HTTP endpoint and identity-generation disposal.
Install the optional `@apollo/client`, `graphql` and `rxjs` peers when selecting this entrypoint.
Keep `useQuery`, `useMutation`, `useFragment`, field policies and error policies native to Apollo.
Create a new session per SSR request and per browser login/logout, tenant or personalization generation;
context/header changes alone never partition the cache. Dispose before changing identity and remount the
provider with the new owner key. Do not share sessions across requests or reuse old hydration.

See [the runnable production-build example](../../examples/apollo-ssr/README.md) for real schema/document
codegen, guard-preserving HTTP, normalized variant fields, client-owned safe hydration and browser tests.
The verified design targets buffered Node SSR. RSC, Suspense, defer, incremental streaming and deployment
profiles are not claimed by this entrypoint. Existing page/auth bridge APIs remain available independently.

## Page experience collector

Create one `createPageExperienceCollector` per actual navigation and keep it outside React effects. `usePageExperience` preserves that identity across StrictMode replay and excludes hidden time. Wire the real content intersection condition, registered actions, consent, transport deadlines and explicit flush boundaries; inspect bounded queue/drop status. Server rendering and prefetch do not call `start`. See [the browser fixture and contracts](../../examples/page-experience/README.md).

An in-flight page-experience flush drains observations added during a successful send, including the final hidden/unmount sample. Each observation gets up to `maxAttempts` sends, including the first. After a failure, the next explicit flush retries eligible observations with the same IDs. New observations keep their full budget even when sent alongside retries.

`status().attempts` counts failed sends for the first queued observation. It is zero when the queue is empty, including while all observations are in flight. Observations added during a send keep their buffer slots. The collector counts exhausted observations and retries that no longer fit in `maxBuffer` as dropped. Revocation invalidates queued and extracted batches.
