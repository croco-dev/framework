---
editUrl: false
next: false
prev: false
title: "LiveSubscriptionProvider"
---

## Methods

### publish()

> **publish**\<`Payload`\>(`topic`, `audience`, `update`): [`LivePublishResult`](/api/events-core/src/type-aliases/livepublishresult/) \| `Promise`\<[`LivePublishResult`](/api/events-core/src/type-aliases/livepublishresult/)\>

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

[`LivePublishResult`](/api/events-core/src/type-aliases/livepublishresult/) \| `Promise`\<[`LivePublishResult`](/api/events-core/src/type-aliases/livepublishresult/)\>

---

### subscribe()

> **subscribe**\<`Payload`\>(`topic`, `audience`, `options`): `AsyncIterable`\<[`LiveUpdate`](/api/events-core/src/type-aliases/liveupdate/)\<`Payload`\>, `any`, `any`\> \| `Promise`\<`AsyncIterable`\<[`LiveUpdate`](/api/events-core/src/type-aliases/liveupdate/)\<`Payload`\>, `any`, `any`\>\>

The caller authenticates and authorizes the audience before calling, including on resume.

#### Type Parameters

##### Payload

`Payload` _extends_ [`LivePayload`](/api/events-core/src/type-aliases/livepayload/)

#### Parameters

##### topic

[`LiveTopic`](/api/events-core/src/type-aliases/livetopic/)\<`Payload`\>

##### audience

[`LiveAudience`](/api/events-core/src/type-aliases/liveaudience/)

##### options

[`LiveSubscriptionOptions`](/api/events-core/src/type-aliases/livesubscriptionoptions/)

#### Returns

`AsyncIterable`\<[`LiveUpdate`](/api/events-core/src/type-aliases/liveupdate/)\<`Payload`\>, `any`, `any`\> \| `Promise`\<`AsyncIterable`\<[`LiveUpdate`](/api/events-core/src/type-aliases/liveupdate/)\<`Payload`\>, `any`, `any`\>\>
