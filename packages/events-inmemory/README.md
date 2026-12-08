# @croco/events-inmemory

`@croco/events-core`용 인메모리 이벤트 버스 구현체입니다. 명시적인 handler resolver와 통합되며, 동시 실행 수를 제한하고 백프레셔를 제어할 수 있습니다.

## 설치

```bash
pnpm add @croco/events-inmemory @croco/events-core reflect-metadata
```

## 사용법

```typescript
import "reflect-metadata";
import { EventBusConfig } from "@croco/events-core";
import { InMemoryEventBus } from "@croco/events-inmemory";

const config = EventBusConfig.getInstance();
const eventBus = new InMemoryEventBus({
  maxConcurrency: 10,
  backpressureStrategy: "block",
  backpressureTimeoutMs: 5000,
});
config.setEventBus(eventBus);

export async function shutdownEventBus(): Promise<void> {
  const result = await eventBus.shutdown({ timeoutMs: 10_000 });
  if (result.status !== "drained") {
    console.error(result.unfinishedHandlers, result.unfinishedReplays);
  }
}
```

`shutdownEventBus`는 애플리케이션 종료 hook 또는 명시적인 종료 경로에서 호출합니다. 종료 전까지는 같은 `eventBus`로
이벤트를 계속 발행할 수 있습니다.

클래스만 구독할 때는 `handlerResolver: { resolve: handlerClass => applicationRuntime.get(handlerClass) }`로
해당 애플리케이션의 resolver를 전달하세요. 이미 생성한 인스턴스는 구독의 `handler`에 직접 전달할 수 있습니다.
둘 다 없으면 발행은 `MissingEventHandlerResolverProblem`을 포함한 실패를 반환합니다. 전역 Container에서
핸들러를 조회하지 않습니다. `logger`와 `runtimeInspector`도 버스 옵션으로 명시하며, 요청에 설정된 inspector는
해당 요청 동안 우선합니다. logger를 생략해도 핸들러 실패는 발행 결과와 trace에 남습니다.

### 실패 재시도와 DLQ 재생

```typescript
import type { DeadLetterPolicy, RetryableEventHandler } from "@croco/events-core";
import { InMemoryDeadLetterQueue, InMemoryEventBus } from "@croco/events-inmemory";

class UserCreatedHandler implements RetryableEventHandler {
  getRetryPolicy(): Partial<DeadLetterPolicy> {
    return { maxRetries: 2, retryDelayMs: 100 };
  }

  async handle(): Promise<void> {
    // event handling
  }
}

const deadLetterQueue = new InMemoryDeadLetterQueue();
const eventBus = new InMemoryEventBus({ deadLetterQueue });
eventBus.subscribe({
  eventName: "user.created",
  handlerClass: UserCreatedHandler,
  handler: new UserCreatedHandler(),
  handlerId: "users.created.v1",
});

// 운영자가 실패 원인을 해소한 뒤 호출합니다.
const replay = await eventBus.replayDeadLetters(10);
console.log(replay.succeeded, replay.failed);
```

DLQ 설정은 명시적으로 opt-in합니다. 설정하지 않으면 기존처럼 각 핸들러를 한 번 실행하고 실패를
`EventPublishFailedError`로 반환합니다. 설정하면 기본 정책을 적용하며, `RetryableEventHandler`가 반환한 값이 버스
정책보다 우선합니다. 소진된 항목은 원래 `eventId`와 실패한 핸들러 ID를 보존합니다. 재생은 그 핸들러만 다시 실행해
이미 성공한 핸들러의 부작용을 반복하지 않습니다.
같은 이벤트를 다시 발행해 핸들러가 성공하면 해당 `(eventId, handlerId)` DLQ 항목을 제거합니다.
제거에 실패하면 `publish()`가 `EventPublishFailedError`로 거부되므로, 저장소를 복구한 뒤 다시 발행해야 합니다.
핸들러를 DI에서 생성하지 못한 경우에는 `handler-resolution-failed` 원인과 재시도 횟수 0으로 항목을 저장합니다.
이때 핸들러 정책은 호출하지 않으며, 버스의 보관 기간을 적용합니다. 의존성 등록 문제를 해결한 뒤 재생할 수 있습니다.

발행 중 DLQ 저장까지 실패하면 `failures`의 `error`는 원래 실행 오류를 유지하며,
`storageError`에 저장 오류를 별도로 반환합니다. 원래 오류의 identity·code·retryability는 유지됩니다.
이때 반환하는 `item`에는 원래 이벤트 ID와 핸들러 ID, payload, 재시도 정보가 있으므로 호출자가 보관했다가
저장소 복구 후 `deadLetterQueue.enqueue(item)`으로 저장하고 재생할 수 있습니다. `item`은 진단 로그에 출력하지
마세요. 저장이 성공하면 `storageError`와 `item`은 반환하지 않습니다.
`item`은 열거되지 않는 필드입니다. 실패 기록을 객체 펼침이나 JSON으로 직렬화하거나 일반 오류 출력으로
기록해도 포함되지 않으므로, 복구할 때는 `failure.item`에 직접 접근해야 합니다.
`EventPublishFailedError`와 `EventPublishDroppedProblem` 모두의 `failures`를 확인하세요. 앞선 핸들러의 DLQ
저장이 실패한 뒤 다른 발행이 실행 슬롯을 차지하면, 남은 구독자는 생략되고 앞선 실패와 복구 항목은
`EventPublishDroppedProblem.failures`로 반환됩니다.

`InMemoryDeadLetterQueue`는 프로세스 로컬 FIFO 구현입니다. 같은 이벤트·핸들러 항목을 중복 저장하지 않고,
`dequeue`한 항목을 원자적으로 제거하며, 실패한 재생은 누적 재시도 횟수와 함께 다시 저장됩니다. 영속성이나 다중
프로세스 조정이 필요하면 `DeadLetterQueue` 계약을 구현한 외부 저장소 어댑터를 주입해야 합니다.

발행과 DLQ 경로는 이벤트 클래스의 prototype과 원본 identity를 유지하며, payload와 메타데이터를 참조 공유 없이 복사합니다.
지원 값은 primitive 데이터(symbol 제외), 일반 객체·null-prototype 객체, 배열, `Date`, `RegExp`, `Map`, `Set`입니다.
순환 참조와 열거 가능한 symbol key도 보존합니다. 사용자 정의 중첩 인스턴스, 함수, binary buffer/view 등 지원하지 않는
값은 `UnsupportedDeadLetterValueProblem`으로 거부합니다. 지원 데이터로 변환한 뒤 다시 발행하거나 저장하세요.
DLQ 설정 여부와 관계없이 같은 복사 경계를 적용합니다. 각 핸들러는 독립된 사본을 받고, 사본 안의 순환 참조와
공유 객체 관계는 유지됩니다. DLQ 없이 사용자 정의 중첩 인스턴스나 함수를 전달하던 앱은 발행 전에 지원 데이터로
변환해야 합니다. 지원하지 않는 값은 핸들러를 실행하기 전에 기존 `UnsupportedDeadLetterValueProblem`으로 거부합니다.

DLQ를 사용하는 버스는 구독에 비어 있지 않은 `handlerId`를 명시해야 합니다. 클래스 이름은 ID로 사용하지 않으므로
클래스 이름이 바뀌거나 코드가 minify되어도 같은 `handlerId`를 유지하면 저장된 항목을 재생할 수 있습니다.
`RegisterEventHandler(EventClass, { handlerId: "users.created.v1" })`로 선언한 ID도 `EventBusConfig.start()`가 전달합니다.
한 버스에서 같은 ID를 서로 다른 클래스에 부여하거나 한 클래스에 여러 ID를 부여할 수 없습니다. 이 연결은
`unsubscribe`나 `clear` 후에도 유지됩니다. 같은 클래스·ID의 재등록과 여러 이벤트 패턴 구독은 가능합니다.
기존 저장 항목이 남아 있는 동안에는 ID를 다른 처리 용도로 재사용하지 마세요.

재생에도 `maxConcurrency`와 대기 timeout이 적용됩니다. `error`·`drop` 전략에서 슬롯이 없으면 항목을 실행하지 않고
실패로 반환해 다시 저장합니다. 이미 꺼낸 배치의 한 항목이 실패해도 나머지 항목은 계속 처리합니다.
`failures`의 `error`는 실행 실패, `storageError`는 재저장 실패를 나타냅니다. `requeued: false`이면 호출자가 반환된
`item`을 보관하고 저장소 복구 후 다시 저장해야 합니다. `item`에는 이벤트 payload가 있으므로 진단 로그에 출력하지
마세요. 어댑터의 `dequeue`는 반환 전에 항목을 원자적으로 제거해야 하며, 별도 성공 확인이 필요한 lease 방식은 지원하지 않습니다.

`shutdown` 후의 재생 요청은 큐에서 항목을 꺼내기 전에 `EventBusIntakeClosedProblem`으로 거부됩니다.
재생 도중 종료가 시작되면 실행 중인 핸들러와 이미 접수한 재생 배치의 dequeue·처리·재저장이 drain 대상이 됩니다.
꺼낸 배치 중 아직 실행하지 않은 항목은 실행하지 않고 다시 저장하며, `failures`에 intake 종료 오류와 재저장 결과를
반환합니다. `drained`는 저장소 작업의 완료까지 확인하지만 재저장 성공을 보장하지는 않습니다. 재생 호출의 결과에서
`requeued: false`와 복구할 `item`도 확인해야 합니다. timeout이나 cancellation은 저장소 작업을 강제로 중단하지 않으며,
`unfinishedReplays`에 배치별 `replayId`·`phase`·`startTime` snapshot을 반환합니다. `phase`는 dequeue 대기,
처리(핸들러와 그 실패 저장 포함), 미실행 항목 재저장을 각각 `dequeue`·`replay`·`requeue`로 구분합니다.
재생 배치는 핸들러 실행 슬롯을 차지하지 않습니다.

## API 레퍼런스

- `InMemoryEventBus`: `publish`, `replayDeadLetters`, `subscribe`, `unsubscribe`, `clear`, `shutdown` 제공
- `InMemoryDeadLetterQueue`: 프로세스 로컬 FIFO·중복 제거·보관 기간 처리
- `InMemoryEventBusOptions`: 동시성, 백프레셔, `deadLetterQueue`, `deadLetterPolicy` 설정
- `BackpressureStrategy`: `drop`, `block`, `error`
- `EventPublishFailedError`: 핸들러 실패를 집계해 반환하는 에러
- `EventPublishDroppedProblem`: `drop` 전략으로 생략된 발행의 전달/누락 수와 선행 핸들러 실패를 제공하는 Problem
- `BackpressureExceededProblem`: 동시성 한도 초과 시 발생하는 Problem
- `BackpressureTimeoutProblem`: `block` 전략의 슬롯 대기가 제한 시간을 초과하면 발생하는 Problem
- `InvalidEventBusConfigurationProblem`: 잘못된 동시성 또는 timeout 설정을 생성 시점에 거부하는 Problem
- `InvalidBackpressureStrategyProblem`: `block`, `drop`, `error` 외의 전략 값을 생성 시점에 거부
- `UnsupportedDeadLetterValueProblem`: 안전하게 복사할 수 없는 발행·DLQ payload·메타데이터 값을 거부
- `InvalidDeadLetterPolicyProblem`: 실행할 수 없는 재시도·보관 정책을 거부하는 Problem
- `DeadLetterQueueNotConfiguredProblem`: DLQ 없이 정책 또는 재생을 요청하면 발생하는 Problem
- `DeadLetterReplayHandlerUnavailableProblem`: 기록된 핸들러를 고유하게 찾을 수 없을 때 재생 항목을 보존하는 Problem
- `InvalidDeadLetterHandlerIdentityProblem`: DLQ 핸들러 ID가 없거나 비어 있거나 클래스와 일관되게 연결되지 않으면 등록을 거부
- `InvalidDeadLetterRetryCountProblem`: 누적 재시도 횟수와 재생 예산이 안전한 정수 범위를 벗어나면 실행을 거부

## 동작 특징

- `maxConcurrency`는 `1`부터 `Number.MAX_SAFE_INTEGER`까지의 정수이며 기본값은 `100`
- `backpressureTimeoutMs`는 `1`부터 `2_147_483_647`까지의 정수이며 기본값은 `5000`
- 잘못된 숫자 설정은 이벤트를 발행하기 전에 `InvalidEventBusConfigurationProblem`으로 거부
- `shutdown`은 즉시 새 publish intake와 슬롯 대기를 닫고, 이미 시작된 핸들러와 재생 배치의 저장소 작업을 제한 시간까지 drain
- drain timeout 또는 cancellation은 `unfinishedHandlers`·`unfinishedReplays` snapshot과 함께 구분된 결과로 반환
- shutdown 이후 publish는 `EventBusIntakeClosedProblem`으로 거부
- `block` 전략은 슬롯이 생길 때까지 대기하되, `backpressureTimeoutMs`를 초과하면 Problem을 발생
- `drop` 전략은 일부 또는 전체 구독자를 생략하면 `EventPublishDroppedProblem`으로 발행을 거부
- `error` 전략은 즉시 Problem을 발생
- OpenTelemetry 활성 시 발행 Span과 핸들러 Span을 자동 기록
- Runtime Inspector의 재시도·enqueue·재생 진단에는 event/handler ID, 횟수, 오류 이름만 기록하고 payload와 오류
  메시지는 기록하지 않음

## 브라우저에 작업 상태 전달하기

`@croco/events-core`의 `defineLiveTopic`으로 JSON payload 타입을 선언하고, 앱 인스턴스마다
`InMemoryLiveSubscriptions`를 한 번 생성합니다. 앱의 작업 저장소에 변경이 확정되면 토픽과
`{ tenantId, recipientId, resourceId }` 주소로 상태를 발행합니다. 같은 토픽을 읽는 GraphQL
구독 resolver는 요청을 인증하고 작업에 대한 접근 권한을 검사한 뒤, 서버가 확인한 주소로
`subscribe()`를 호출합니다. 요청 취소·세션 만료·권한 철회를 전달하는 `AbortSignal`을 연결합니다.
GraphQL resolver는 요청을 먼저 검증하고, 전송 계층이 실제로 업데이트를 읽기 시작할 때 구독을 엽니다.
재연결할 때도 같은 권한 검사를 거칩니다.

실제 Node GraphQL 서버에서 인증, 수신자 격리, SSE 전송, 재연결, 권한 철회를 확인하는 예제는
[GraphQL live updates fixture](../transports-graphql/src/tests/GraphQLServer.streaming.spec.ts)에 있습니다.

- `after` 없이 연결하면 이후 발행부터 받습니다. 마지막으로 처리한 업데이트의 `cursor`를 보내면
  같은 토픽과 주소에서 남아 있는 후속 업데이트를 발행 순서대로 받습니다. 이력이 밀려났거나 서버가
  재시작했거나 재생 분량이 대기열 한도를 넘으면 `resume-unavailable`을 반환합니다.
  앱의 작업 조회 API에서 현재 상태를 읽고 새 구독을 시작합니다.
- 같은 토픽과 주소에서 보관 중인 `eventId`의 JSON 바이트가 같으면 최초 cursor를 반환합니다.
  JSON 바이트가 다르면 `event-conflict`를 반환합니다. 이력이 밀려난 뒤에는 동일 ID도 새 발행이
  될 수 있으므로 소비자는 필요에 따라 event ID를 기준으로 중복을 처리합니다.
- 스트림마다 대기열 한도를 적용합니다. 느린 구독자의 대기열이 차면 해당 스트림을
  `slow-consumer`로 종료합니다. 권한 신호가 종료되면 대기 중인 업데이트를 폐기합니다.
  이미 소비자나 전송 계층으로 전달한 데이터는 회수할 수 없습니다.
- `maxSubscribers`는 프로세스 내 동시 구독 수(1~10,000)이며,
  `maxSubscribersPerRecipient`는 토픽과 리소스를 합산한 테넌트 내 수신자별 동시 구독 수입니다.
  수신자별 한도는 1 이상, 전체 한도 이하입니다. 공유 프로세스에서는 전체 한도보다 낮게 설정합니다.
- `maxPendingPerSubscriber`는 구독별 대기 메시지 수(1~256), `maxHistory`는 앱 전체 재생 메시지 수
  (1~10,000), `maxPayloadBytes`는 메시지당 UTF-8 JSON 크기(1~65,536바이트)입니다.
  숫자는 유한해야 하며, 배열의 빈 항목이나 커스텀 직렬화 함수가 들어 있는 payload는 거절합니다.
  앱은 프로세스 메모리 예산에 맞춰 한도를 함께 설정합니다.

| 프로필               | 지원 범위                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| Kubernetes Node Host | 단일 Node 프로세스에서 GraphQL SSE를 실행할 수 있습니다. 로컬에서 실제 HTTP 연결을 검증합니다. |
| AWS Lambda           | 현재 Lambda HTTP 프로필에서 이 구독 경로는 미지원입니다.                                       |
| Cloudflare Workers   | 현재 Fetch 전용 GraphQL 전송은 subscription 스키마를 거절합니다.                               |

재생 이력과 중복 확인은 해당 프로세스의 메모리에 한정됩니다. 작업의 영속 상태와 사건 기록은 각각
앱 저장소와 기존 도메인 이벤트 경로가 담당합니다.
