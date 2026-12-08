---
editUrl: false
next: false
prev: false
title: "InMemoryLiveSubscriptions"
---

An application-owned, process-local provider with bounded, best-effort replay.

## Implements

- [`LiveSubscriptionProvider`](/api/events-core/src/interfaces/livesubscriptionprovider/)

## Constructors

### Constructor

> **new InMemoryLiveSubscriptions**(`options`): `InMemoryLiveSubscriptions`

#### Parameters

##### options

[`InMemoryLiveSubscriptionsOptions`](/api/events-inmemory/src/type-aliases/inmemorylivesubscriptionsoptions/)

#### Returns

`InMemoryLiveSubscriptions`

## Methods

### publish()

> **publish**\<`Payload`\>(`topic`, `audience`, `update`): [`LivePublishResult`](/api/events-core/src/type-aliases/livepublishresult/)

#### Type Parameters

##### Payload

`Payload` _extends_ [`LivePayload`](/api/events-core/src/type-aliases/livepayload/)

#### Parameters

##### topic

[`LiveTopic`](/api/events-core/src/type-aliases/livetopic/)\<`Payload`\>

##### audience

[`LiveAudience`](/api/events-core/src/type-aliases/liveaudience/)

##### update

[`LivePublication`](/api/events-core/src/type-aliases/livepublication/)\<`NoInfer`\<`Payload`\>\>

#### Returns

[`LivePublishResult`](/api/events-core/src/type-aliases/livepublishresult/)

#### Implementation of

[`LiveSubscriptionProvider`](/api/events-core/src/interfaces/livesubscriptionprovider/).[`publish`](/api/events-core/src/interfaces/livesubscriptionprovider/#publish)

---

### subscribe()

> **subscribe**\<`Payload`\>(`topic`, `audience`, `__namedParameters`): `ReadableStream`\<[`LiveUpdate`](/api/events-core/src/type-aliases/liveupdate/)\<`Payload`\>\>

The caller authenticates and authorizes the audience before calling, including on resume.

#### Type Parameters

##### Payload

`Payload` _extends_ [`LivePayload`](/api/events-core/src/type-aliases/livepayload/)

#### Parameters

##### topic

[`LiveTopic`](/api/events-core/src/type-aliases/livetopic/)\<`Payload`\>

##### audience

[`LiveAudience`](/api/events-core/src/type-aliases/liveaudience/)

##### \_\_namedParameters

[`LiveSubscriptionOptions`](/api/events-core/src/type-aliases/livesubscriptionoptions/)

#### Returns

`ReadableStream`\<[`LiveUpdate`](/api/events-core/src/type-aliases/liveupdate/)\<`Payload`\>\>

#### Implementation of

[`LiveSubscriptionProvider`](/api/events-core/src/interfaces/livesubscriptionprovider/).[`subscribe`](/api/events-core/src/interfaces/livesubscriptionprovider/#subscribe)
