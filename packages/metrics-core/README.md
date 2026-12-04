# @croco/metrics-core

MRR, churn, NRR, GRR, Quick Ratio, LTV, carrying capacity를 계산하는 SaaS 지표 엔진입니다.

## 실험의 cluster 배정 검증

`summarizeExperiment`에서 `randomizationUnit: "cluster"`를 사용하면 같은 `clusterId`의 모든 구성원은
하나의 variant에 배정되어야 합니다. 여러 variant에 걸친 cluster는 집계와 SRM 계산 전에
`ExperimentInputProblem` (`metrics-core/experiment-input-invalid`)으로 거절됩니다.
배정 원천에서 cluster별 variant를 바로잡은 뒤 다시 계산하세요. 한 variant 안의 여러 구성원은 계속
하나의 cluster 표본으로 계산하며, `randomizationUnit: "unit"`에서는 이 제약을 적용하지 않습니다.

사전 처치 속성별 slice에서 `assigned`는 해당 속성값을 가진 구성원 수이고, `n`은 그 구성원들이 속한
cluster 수입니다. 각 cluster의 평균은 해당 slice에 속한 구성원의 유효한 결과로 계산하며, 결과가 있는
cluster의 평균에 동일한 가중치를 줍니다. 속성값이 없거나 `null`, 빈 문자열이면 `__missing__`에
포함됩니다. 구성원들의 속성값이 서로 다르면 같은 cluster가 여러 slice에 한 번씩 집계될 수 있으므로,
slice별 `n`을 합산해 variant의 cluster 수를 구할 수 없습니다.

## 배정자당 수납·환불·비용 비교

`OutcomeLedgerNormalizer`와 `compareAssignedOutcomes`는 고정 배정표에 포함된 모든 unit을 분모로 사용합니다.
수납에서 환불, 별도 현금성 보상, 확정 직접 발송비를 차감합니다. 수납에 반영된 할인은 다시 차감하지 않으며,
noncash 액면은 별도로 표시합니다. 포함하지 않은 비용이 있으므로 결과는 영업이익이나 순이익이 아닙니다.

금액은 정수 minor-unit 문자열, 인당 금액과 군 간 차이는 `{ numerator, denominator }` 문자열 분수입니다.
통화별로 계산하며 자동 FX 환산이나 통화 합산을 하지 않습니다. 관측된 차이는 causal uplift를 뜻하지 않습니다.
각 100명을 배정하고 control 수납 100000/환불 20000, test 수납 110000/환불 15000/현금보상 20000/발송비 1000이면
인당 금액은 800/740, test−control 차이는 −60입니다.

| 입력 상태                               | 처리                                              |
| --------------------------------------- | ------------------------------------------------- |
| 같은 source/eventId의 동일 재전송       | 한 사건으로 계산                                  |
| 같은 source/eventId의 상충 payload      | `OutcomeProblem`                                  |
| source ref가 있는 correction            | 별도 row가 원 row를 대체하며 과거 cutoff에서 재현 |
| effective/known cutoff 이후 row         | 해당 revision에서 제외                            |
| subject 누락·미배정 사건·연결 없는 환불 | 사유와 제외 수를 남기는 부분 결과                 |
| 누락 비용·미확정 provider·pending 환불  | 알려진 구성 금액만 표시, 인당 비교와 차이는 null  |
| 분모 0                                  | 인당 금액과 해당 차이는 null                      |

각 arm/source/kind/currency의 coverage를 명시해야 확정 0과 누락 입력을 구분할 수 있습니다. 보존되지 않은 리텐션 정보는
0%가 아닌 null입니다. 환불률의 분모는 수납한 배정 subject, 리텐션율의 분모는 전체 배정 unit입니다.
리텐션 입력은 host가 같은 배정표·effective/known cutoff에 맞춰 확정한 상태이며, 이 계산기가 별도 관측 기간을 추정하지 않습니다.
고정 정의는 `ASSIGNED_OUTCOME_DEFINITION`이며 서버는 `hashAssignedOutcomeDefinition`과 `hashAssignedOutcomeInput`으로
정의와 배정표·원천·cutoff·revision의 입력 hash를 검증합니다. 순수 계산 API는 저장소나 worker를 시작하지 않습니다.

`createWarehouseAssignedOutcomeLoader`를 사용하는 native 조회는 `events: []`와 해당 요청의
`hashAssignedOutcomeInput` 값을 제출합니다. 호출자는 warehouse row를 미리 읽거나 그 hash를 알 필요가 없습니다.
loader는 고정 snapshot에서 row를 읽은 뒤 전체 입력의 hash를 계산하고, 보고서는 이 실제 입력 hash를 기록합니다.
순수 조회는 제출한 전체 입력 hash를 계속 검증합니다. 조회 cache는 제출 요청 전체의 digest와 권한 context의
source revision·snapshot ref에 연결됩니다.

이 loader는 하나의 canonical `WarehouseSnapshot`을 읽습니다. 여러 source를 등록할 수 있지만 각 source revision은
고정 snapshot revision과 같아야 하며, 각 source에 대응하는 snapshot ref도 모두 같은 snapshot id여야 합니다.
모든 source가 snapshot의 source coverage에 있어야 합니다. 공유 snapshot은 한 번만 순회하여 금액을 중복 계산하지
않습니다. 서로 다른 snapshot이나 revision은 읽기 전에 거부하며, 별도 snapshot을 결합하지 않습니다.

DB 없는 실제 계산과 관리 화면 예제는 `examples/assigned-outcomes`에 있습니다. 원문 보관·삭제·masking·접근 권한은
기존 host의 source boundary가 소유하며, 관리 화면에는 원 배정 subject와 원천 사건 식별자가 전달되지 않습니다.

## 비동기 소비 이후의 조회 결과 공개

`@croco/metrics-core/runtime`의 `MetricReadService.prepareResultRelease(outcome)`는 원본 등록 쿼리 결과에
대한 `MetricReadRelease`를 반환합니다. 데이터가 없거나 다른 service의 결과·복사본이면 `undefined`입니다.
소비자가 조회 이후 다른 비동기 검증을 수행한다면, `release.action`에 대한 metric grant와 소비자의 작업 권한을
같은 신뢰된 인가 snapshot에서 얻어야 합니다. 이후 `release.authorize(metricGrant)`를 동기 호출하고 추가 await 없이
응답을 마스킹·투영합니다. 별도 비동기 권한 검사를 연달아 호출하면 두 검사 사이에 다른 권한이 폐기될 수 있습니다.

새 grant는 원래 reader의 `MetricReadAuthority`에서 받아야 합니다. 권한·privacy epoch, principal, source snapshot이
바뀌거나 필요한 필드가 폐기되거나 현재 예산을 넘으면 공개를 차단합니다. 원래 조회의 deadline과 취소 신호도 계속 적용됩니다.
이 receipt는 직렬화하거나 저장하는 인증 토큰이 아니며, 비동기 저장 중의 원자적 권한 검증·보관·삭제는 host가
소유합니다. 실제 조합은 `examples/seo-workbench`의 공통 policy 함수와 `authenticate(metricAction)`에서 확인합니다.

## 설치

```bash
pnpm add @croco/metrics-core
```

## 사용법

```ts
import { MetricsEngine } from "@croco/metrics-core";

const engine = new MetricsEngine(
  mrrCalculator,
  retentionCalculator,
  growthCalculator,
  carryingCapacityCalculator,
  ltvCalculator,
  snapshotScheduler,
);

const mrr = await engine.calculateMRR(subscriptions, planProvider);
const nrr = await engine.calculateNRR(10000, movement);
const ltv = await engine.calculateLTV({ arpa, monthlyChurnRate: 0.03, currency: "USD" });
```

```ts
import { RetentionCalculator } from "@croco/metrics-core";

const retention = new RetentionCalculator();

const logoChurnInput = { startingCustomers: 100, churnedStartingCustomers: 10 };
const logoChurn = await retention.calculateLogoChurn(logoChurnInput); // 10
await retention.calculateRetention(10000, movement, logoChurnInput);
```

Logo churn은 기간 초에 활성 상태였던 고객 중 기간 내에 해지하고 기간 말에도 비활성 상태인 고객의 비율입니다.
고객 ID 기준으로 한 번만 집계합니다. 기간 내 재활성화 후 기간 말까지 활성 상태인 고객은 해지 수에서 제외하고,
기간 중 새로 유입된 고객은 분자와 분모 모두에서 제외합니다. 기초 고객 100명 중 10명이 해지하고 20명이 새로
유입되면 기말 고객은 110명이고 logo churn은 10%입니다.

기존에 기초·기말 전체 고객 수를 위치 인자로 전달했다면, 기초 고객 명단을 기준으로 해지 고객 수를 집계해
`{ startingCustomers, churnedStartingCustomers }`로 전달하세요. 두 전체 고객 수만 있으면
`calculateRetention`에서 이 인자를 생략하세요. 기초 고객이 0명이거나 집계 근거가 없으면
`logoChurn`은 `null`입니다. 두 수는 음이 아닌 안전한 정수여야 하며, 해지 고객 수가 기초 고객 수를
초과하는 등 유효하지 않은 집계도 `null`을 반환합니다. `RetentionMetrics.logoChurn`을 사용하는 코드에서도
`null`을 측정 불가 상태로 처리하세요.

## API 레퍼런스

### 핵심 클래스

- `MetricsEngine`, 계산기들을 묶어 단일 API로 제공합니다.
- `MrrCalculator`, 구독 스냅샷 기반 MRR을 계산합니다.
- `RetentionCalculator`, churn, GRR, NRR, logo churn을 계산합니다.
- `GrowthCalculator`, Quick Ratio와 성장 지표를 계산합니다.
- `LtvCalculator`, ARPA와 LTV를 계산합니다.
- `CarryingCapacityCalculator`, 운영 수용 한계를 계산합니다.
- `SnapshotScheduler`, 메트릭 스냅샷 생성과 저장을 담당합니다.

### 주요 타입

- `MetricsSnapshot`, `GrowthMetrics`, `RetentionMetrics`, `CustomerMetrics`
- `MRRMovement`, `SubscriptionSnapshot`, `PlanSnapshot`
- `Period`, `Money`, `Percentage`
- `RevenueCCConfig`, `UserCCConfig`, `SimulationConfig`, `LtvConfig`

### 인터페이스와 문제 타입

- 인터페이스: `MetricsRepository`, `ActiveUserProvider`, `PlanProvider`
- 문제 타입: `MixedCurrencyMRRProblem`, `GrossMarginRequiredProblem`, `CarryingCapacitySimulationProblem`, `SnapshotTenantRequiredProblem`

## 구현 포인트

- 지표 입력은 billing, membership, metering 스냅샷과 쉽게 결합되도록 타입 중심으로 설계되었습니다.
- `metrics-billing` 패키지를 사용하면 billing 이벤트를 metrics 흐름으로 연결할 수 있습니다.
- 스냅샷 저장소는 `MetricsRepository`를 구현해 교체할 수 있습니다.
- PostgreSQL과 TimescaleDB 구현은 `@croco/warehouse-postgres/metrics`에서 제공합니다.

## 등록 지표와 검증 조회

`defineMetric`은 fact 컬럼의 의미를 명시합니다. 금액은 통화별 그룹이나 통화 필터가 있어야 하며, `int64`와 `decimal` 입력과 결과는 정밀도를 잃지 않도록 문자열로 다룹니다.

```ts typecheck
import { compileMetric, defineMetric, evaluateMetric, project, sum } from "@croco/metrics-core";

const captures = {
  name: "captures",
  kind: "transaction",
  sourceRefs: ["payments"],
  columns: {
    capturedAt: { type: "instant" },
    amountMinor: { type: "money", currency: "currency" },
    currency: { type: "currency" },
  },
} as const;

const definition = defineMetric("cash_received", {
  version: 1,
  from: captures,
  measure: sum(project(captures, "amountMinor")),
  groupByRequired: [project(captures, "currency")],
  time: project(captures, "capturedAt"),
  population: "captured payments",
  unit: "minor",
});
const identity = await compileMetric(definition);
const result = evaluateMetric(
  definition,
  [{ capturedAt: "2026-09-01T00:00:00.000Z", amountMinor: "9007199254740993", currency: "USD" }],
  {
    from: "2026-09-01T00:00:00.000Z",
    to: "2026-10-01T00:00:00.000Z",
  },
);
```

`@croco/metrics-core/runtime`의 `MetricReadService`는 신뢰된 애플리케이션 코드에서만 정의와 조회 executor를 등록합니다. 권한 제공자가 principal, 필드 권한, source revision, snapshot ref, 예산 및 permission/privacy epoch를 공급합니다. 검수된 보고서가 principal, 정의 hash, 기간, 필터, 출처 revision, 품질, 현재 권한과 일치하면 executor를 호출하지 않습니다. 불완전하거나 오래된 보고서는 승인된 출처·품질·진단 metadata와 함께 명시 상태로 반환하고 기본적으로 원본 결과값은 제외합니다. 등록 query가 `partialDataPolicy: "authorized"`를 명시한 경우에만 현재 권한을 재검증한 부분 결과를 포함합니다. 오래된 결과값은 항상 제외합니다. 권한 거부는 metadata 없이 반환합니다. PostgreSQL fact 읽기와 SnapshotSet 고정은 warehouse provider 구현에 속하며 이 경로가 대신 제공하지 않습니다.

`listRegisteredQueries(signal?)`는 현재 권한으로 읽을 수 있는 조회의 ID·version·정의 참조·단위·필드·예산을 반환하며, executor와 schema 함수는 노출하지 않습니다. 정의 목록·설명·보고서·조회 실행 메서드는 마지막 인자로 invocation의 `AbortSignal`을 받습니다. 이 신호와 신뢰 context의 취소 신호를 함께 적용하고, `metrics-core/read-cancelled`와 `metrics-core/read-timeout`을 구분합니다. 등록 input schema의 검증 실패는 원본 오류 내용을 제외한 `metrics-core/invalid-query-input`으로 반환합니다. CLI/MCP에서는 [`@croco/cli/agent`](../cli/README.md#authorized-reads-for-coding-agents)를 통해 같은 서비스를 사용합니다.

## Activation candidates

`calculateActivationCandidates(rows, definition)` compares explicitly declared action windows and
frequency or active-day thresholds. Each window is an anchor-relative `[fromMs,toMs)` interval;
the outcome window follows every action window. Definitions preserve timezone, unit, subject kind,
new/returning cohort policy, source revisions and source run. Counts are pre-aggregated, validated
inputs, not event logs: a source must compute them for exactly the declared windows.

Every candidate reports DO (all achievers), RE (retained achievers), NO (retained non-achievers),
eligible subjects, disjoint exclusion counts, support (`DO / eligibleN`), precision (`RE / DO`),
coverage (`RE / (RE + NO)`) and NOREDO (`RE / (NO + DO)`). NOREDO is not F1.
Zero denominators return null with a reason. Null outcomes, incomplete observation and missing
counts remain explicit exclusions; malformed counts and overlapping outcome windows fail with
`ActivationValidationProblem`. Minimum support is a filter, not an optimality or causal guarantee.
Verified threshold-specific achievement timestamps enable a cumulative curve; totals alone do not.
Reports contain aggregates, not subject identifiers. `hashActivationInputs` returns deterministic
SHA-256 input and definition identities.

The server-only composition path `@croco/metrics-core/runtime` provides `importActivationSource`
using `@croco/etl-core/source`, and `readActivationWarehouse` using the existing pinned,
authorized warehouse reader. `ActivationColumnBinding` maps flat source columns into the same
normalized calculator. Imports retain decoder diagnostics; source/page/row/byte budgets and
cancellation fail explicitly. A caller pins the native snapshot, binds its source revision/run,
resolves access on the server, and supplies the declared projection; this package does not own SQL
or create a storage engine. The standalone calculator does not require PostgreSQL.

`registerActivationQuery` wraps that calculation in a trusted `RegisteredMetricQuery` for the
existing `MetricReadService`. Sources must supply their actual quality metadata; partial or stale
quality is not promoted to complete. Source revisions and anchor windows are checked before
returning aggregates. Host adapters retain responsibility for immutable source runs, current
permission/privacy checks and mapping native quality to the metric-read contract.

See [the runnable standalone/import/native example](../../examples/activation-candidates/README.md).
The admin service preserves candidate definition and source hashes in existing host persistence;
the React explorer displays these same results and saves only the viewed source evidence.

## Historical policy replay

`validatePolicyReplayInput(unknown)` imports a detached, recursively frozen JSON input.
Explicit `undefined` values and sparse arrays are not JSON and fail with `PolicyReplayProblem`;
omit optional properties when the source has no evidence.
`replayPolicy(input)` performs the same pure calculation used by the admin inspector.
`createPolicyReplayReport(input)` adds SHA-256 definition/input hashes using Web Crypto;
`serializePolicyReplayReport(report)` and `importPolicyReplayReport(json)` round-trip the
snapshot, with import recomputing the result and rejecting tampering.

```ts typecheck
import { createPolicyReplayReport, validatePolicyReplayInput } from "@croco/metrics-core";

const input = validatePolicyReplayInput({
  scope: { appId: "shop", environment: "test", tenantId: "tenant-1", subjectKind: "user" },
  snapshotRef: "campaign:reviewed-snapshot",
  currency: "KRW",
  unit: "won",
  observationWindow: {
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-01-02T00:00:00.000Z",
    completed: true,
  },
  attributionWindowMs: 3600000,
  definition: {
    revision: "filter-v1",
    existingPredicate: { op: "all" },
    newPredicate: { op: "eq", trait: "eligible", value: true },
    unknownPolicy: "preserve",
    scenarios: ["click-only", "post-send-inclusive"],
    changes: ["filter"],
  },
  rows: [
    {
      subjectId: "synthetic-1",
      atDecision: "2026-01-01T01:00:00.000Z",
      traitsAtDecision: { eligible: false },
      dispatch: { dispatchId: "message-1", at: "2026-01-01T02:00:00.000Z" },
      touchpoints: [],
      outcomes: [],
      cost: { amount: 10, currency: "KRW" },
    },
  ],
});
const report = await createPolicyReplayReport(input);
// report.result.excludedN === 1; observedCostSaved.amount === 10
```

The restricted predicate DSL supports `all`, scalar `eq`/`neq`, numeric `gte`/`lte`,
`and`, `or`, and `not`. Missing decision-time traits remain unknown; current profile
fields are rejected. `unknownPolicy` changes effective populations while preserving
`unknownN` and changes the definition hash. V1 requires one consistent historical
decision/trait snapshot per subject; multiple dispatches can share that decision.
Separate replays are required for different decisions of the same subject.

All dates use canonical ISO UTC timestamps. Observation windows include the start
and exclude the end; attribution includes dispatch and the configured end boundary.
Actual dispatch timestamps must follow the decision, and clicks must follow dispatch.
A financial event carries a unique `eventId`, timestamp, amount and matching currency.
Repeated identical events across messages receive single credit in each scenario;
conflicting event identities fail with `metrics-core/invalid-policy-replay`.
Visits count distinct subjects per category. An event referenced by several messages
is classified post-click first, then post-send non-click, then pre-send. A subject can
appear in several visit categories when it has different events.

Omit `touchpoints` or `outcomes` when the source lacks that evidence; an empty array
means the source observed no such events. Coverage counts and scenario availability
remain explicit. Missing dispatch costs are unavailable or partial, never imputed.
Cost savings assume unchanged unit prices. Incomplete windows remain partial.
Content/frequency/timing changes carry a limitation against simple filter-removal
interpretation. No output identifies causal uplift, lost revenue, or individual
counterfactuals. Full report JSON contains source rows: hosts must authorize storage
and must project/redact exports according to their field permissions.

## Behavior retention and frequency

The pure `computePeriodicRetention`, `computeCohortRetention`, and
`computeFrequencyDistribution` functions accept normalized observations. They do
not require a database and do not change the MRR retention calculators.

```ts no-check
import { computePeriodicRetention } from "@croco/metrics-core";

const result = computePeriodicRetention(definition, dataset, {
  baseline: { kind: "calendar", from: "2024-02-19T00:00:00Z", to: "2024-02-26T00:00:00Z" },
  returning: { kind: "calendar", from: "2024-02-26T00:00:00Z", to: "2024-03-04T00:00:00Z" },
});
```

- A definition fixes `id`, string `version`, `subjectKind`, IANA `timezone`,
  registered `actions`, `deletedSubjectPolicy` (`include` or `exclude`), and
  `historyStart` (the earliest possible behavior, including imported history).
- A dataset carries matching `definitionId`, `version`, `subjectKind`, and
  `timezone`, explicit `{ appId, environment, tenantId }` scope, `events`, optional
  `completeThrough` / `knownHistoryFrom`, and optional `deletedSubjectIds`.
  Every observation carries the same scope plus `subjectId`, `source`, `eventId`,
  `occurredAt`, and `action`. Tenant IDs cannot be omitted or mixed.
- Calendar windows accept explicit offset-qualified instants at local midnight.
  Their elapsed length can change across daylight saving transitions. Rolling
  windows use `{ kind: 'rolling', anchor, durationMs, index }`; each window begins
  at `anchor + durationMs * index`. All windows are half-open `[from, to)`.
- Periodic retention divides baseline subjects active again in the returning
  window by baseline subjects. New returning-window subjects cannot inflate it.
  Cohort retention additionally excludes subjects with earlier registered
  behavior. It reports insufficient history until `knownHistoryFrom` covers
  `historyStart`; it never labels unknown first observations as lifetime first use.
- Missing `completeThrough` or a cutoff before the window end yields
  `provisional`; incomplete history yields `insufficient`. Both return `value:
null` with a reason, while preserving observed counts. Complete zero
  denominators also return `null`. Available values are ratios from zero to one.
- Frequency measures `count` or distinct local `activeDays` among subjects with
  registered activity in the window. Buckets expose subject counts and their
  denominator; the result-level numerator and denominator describe the active
  population. A zero-frequency population requires a separate subject registry
  and is not inferred from event rows.
- Only retransmissions with the same scope, source, event ID, subject, action,
  and instant are deduplicated. Conflicting identities throw
  `ConflictingBehaviorEventProblem`; malformed definitions, scope, timestamps,
  and windows throw `InvalidBehaviorMetricProblem` with a stable `field`.
- Deletion never silently changes a denominator: `include` preserves subjects;
  `exclude` records excluded subjects with reason `deleted`. Definitions must
  change version when their policies change. Results include source references
  and subject membership with inclusion reasons, action counts, and active days
  for server-side authorized, bounded drilldown. Do not expose whole datasets or
  these subject lists directly to untrusted browser clients.

### Shared behavior sources

The `@croco/metrics-core/runtime` entrypoint exports `importBehaviorSource` (the shared `@croco/etl-core/source` CSV/JSONL decoder), `collectBehaviorSource`, `normalizeBehaviorRow`, `readBehaviorWarehouse` and `registerBehaviorQuery`. `BehaviorColumnBinding` maps source columns to the normalized observation contract. Scope columns may be omitted only when trusted source metadata supplies the authorized scope, as with warehouse rows whose scope is owned by `WarehouseAccess`. Imports with mapped scope columns reject cross-tenant rows. Metadata must carry actual completeness/history/deletion evidence; absence remains unknown.

The warehouse binding shares the bounded page runner with activation metrics. It pins snapshot and permission/privacy epochs, bounds rows/bytes/pages, detects repeated cursors and honors cancellation. It does not copy provider SQL. The host pins the catalog snapshot and obtains quality/coverage evidence before supplying metadata.

`registerBehaviorQuery` registers a fixed versioned selection, scope and source revisions with `MetricReadService`. Behavior definition versions remain strings; `queryVersion` is the positive integer registration version. The returned definition hash covers the semantic declaration and limits. The service authorizes fields and budgets, verifies source provenance and returns aggregate results without subject or event identities. Incomplete observation or first-behavior history produces partial evidence; it cannot become a verified result even if the source declares complete quality. Registered read windows must cover the selection and its required history.

The definition hash and query input key use the same digest. Object key order has no effect, including in nested objects. Array order contributes to the digest. If an existing verified behavior report carries a different digest from the current registration, regenerate and review that report before reusing it. Reports whose digest already matches continue through the usual verification checks.

## State-transition growth models

`validateStatePartition`, `estimateTransitionMatrix`, `projectGrowthModel` and
`backtestGrowthModel` are independent pure APIs. `projectGrowthModel` is named separately from the
existing metric-expression `project` builder. A `GrowthModel` declares business state IDs, labels and
evidence, purpose, assumptions, version, unit, cadence, definition cutoff and a training window.
State names are application-owned; no NAU/EAU/RAU partition is imposed.

`collectGrowthHistory` consumes a bounded async normalized row reader; `importGrowthHistory` shares the
ETL CSV/JSONL decoder with an explicit numeric period schema. Declare every contiguous period and its
completeness. Duplicate subject/period rows reject; a subject missing in the next period produces a
`missing-state` diagnostic, marks that population unknown and excludes the transition. Continued
absence stays unknown until the subject's state is observed again. Model exits
explicitly as business states. New subjects are measured inflows. No subject rows appear in the
returned aggregate dataset. `importGrowthCounts` validates a dense count matrix and population totals
and explicitly reports `aggregate-only` partition validation. A counts DTO cannot verify individual
membership. All readers must be bound to the declared app/environment/tenant and source revision.

Training pools fully observed transitions whose destination population is at or before the declared
training end. Excluded periods and each origin denominator are returned. Empty origins reject rather
than becoming self loops. Projection uses row vectors and a finite configured horizon; every inflow
has the model unit. Explicit replacement rows retain their correction rationale and must sum to one
within `1e-9`, with no negative, NaN or infinite values. Computation never consumes UI-rounded values.

Backtesting fixes the training end, requires the definition cutoff at or before it, and compares a
first-order projection with last-value on every state/test period. State definitions and assumed
backtest inflows must be decided before the cutoff; source evidence and that human assertion are not
proof of causal effects. Future transition counts never enter training. Incomplete actual populations
stay null with a reason. MAE means average absolute cell error in the population unit; MAPE is a
fraction. Zero actual MAPE retains null cell errors and `actual-zero`, and makes the mean undefined
rather than silently dropping cells. Numeric error overflow rejects with `backtest-overflow`
instead of publishing Infinity. There is no infinite-horizon market-size estimate.

Invalid definitions, missing array cells, units, probabilities, empty training rows and exceeded configured budgets throw
`GrowthModelProblem` (`metrics-core/invalid-growth-model`) with a precise `field`. Bounds are input
controls, not promised performance. See [the independent executable example](../../examples/growth-model/README.md)
for full input contracts and UI composition. Existing user CC and revenue calculations are unchanged.

## Page experience

`calculatePageExperience` computes an ordered view/engagement/attempt/committed funnel from validated session and page-instance rows. Definitions fix distinct units, observable content, foreground time, action, timezone and session window. Missing coverage, open sessions and zero denominators remain explicit; GA4 import retains its own provider definition and session denominator. The `/runtime` source adapters reuse shared ETL decoding, bounded warehouse reads and registered metric authority. See [the standalone and browser example](../../examples/page-experience/README.md) for trust, privacy, lateness, receipt, native PostgreSQL and lifecycle constraints.

Page experience excludes rows whose session telemetry is missing or whose event falls outside the declared session window from the ordered funnel. `orphanRows` and `orphan-rows-excluded` expose this loss; affected retained sessions are unknown. Matching committed receipts remain confirmed, unlinked outcomes. Registered reads report partial temporal quality whenever orphan rows exist, including when no retained session can be marked unknown. Incomplete metadata coverage or a watermark missing/short of the reporting window also keeps empty cohorts partial; the absence of rows does not establish complete observation. Contradictory browser sequences (multiple views, mixed pages or impossible visible durations in one instance) exclude that instance from funnel counts. `invalidInstances` and `invalid-instances-excluded` expose the loss, affected sessions become unknown and registered reads report partial quality. Other instances and independently confirmed outcomes remain readable. Malformed rows, immutable event identity conflicts and server-bound subject mismatches remain validation errors.

Page-instance observations or committed receipts without their matching view keep the affected session unknown. Confirmed outcomes remain readable and unlinked; another observed instance in that session cannot establish a definitive bounce. For subject units, the gap also applies across that subject's sessions in the same cohort. Rows for a different page do not create this gap in the selected page report.

Gap propagation and the orphan/invalid-instance quality counters concern the selected page. An invalid instance containing that page remains quarantined even when it also contains another page; errors confined to a separate, unrelated page instance do not make the selected page unknown.

Distinct subject coverage also includes relevant observations excluded from the funnel, such as missing session telemetry, quarantined instances and out-of-session rows. Known sessions outside the selected cohort remain excluded. Receipts preceding their matching view preserve the outcome but leave timing incomplete. Missing observation never fabricates a view, engagement or funnel conversion.

## 고정 가격으로 MRR snapshot 계산

`SubscriptionSnapshot`에는 `id`, `planId`와 필수 `pricingRef`를 전달합니다. `pricingRef`는
과거 입력과 함께 보관하는 불변 가격 식별자이며 현재 유효한 plan을 가리키는 alias가 아닙니다.
`PlanProvider.getPlanVersion(pricingRef)`는 실행 시각과 관계없이 같은 가격·통화·청구 주기를
반환하고, 찾을 수 없으면 `null`을 반환해야 합니다. `PlanSnapshot.id`는 plan family ID입니다.

`MrrCalculator`, `MetricsEngine.calculateMRR`, `SnapshotScheduler`는 이 참조만 사용합니다.
참조 누락·조회 실패·plan family 불일치는 `SubscriptionPricingUnavailableProblem`
(`metrics-core/subscription-pricing-unavailable`)으로 실패하며 현재 가격으로 대체하거나
해당 구독을 제외하지 않습니다. 실패한 snapshot은 저장되지 않습니다. 원래 고정 가격 근거를
복구한 뒤 재계산하세요. 기존 `{ id, planId }` 입력과 `getPlan(planId)` provider는 이 계약으로
마이그레이션해야 합니다. 과거 참조를 모르면 현재 버전으로 채워 과거 가격으로 간주하지 마세요.

Billing 구독은 `pricingRef: subscription.planVersionRef`로 매핑하고 `@croco/metrics-billing`의
`BillingEventHandler`를 provider로 사용할 수 있습니다. metrics-core는 billing 타입에 의존하지 않습니다.
