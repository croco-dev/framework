---
editUrl: false
next: false
prev: false
title: "InMemoryReferralStore"
---

Single-process store with serialized, isolated transactions. Each callback
works on a deep snapshot; only a successful callback publishes its state.
Reads on the store see committed state while the callback is running.

## Implements

- [`ReferralStore`](/api/referral-core/src/interfaces/referralstore/)
- [`ReferralTx`](/api/referral-core/src/interfaces/referraltx/)

## Constructors

### Constructor

> **new InMemoryReferralStore**(): `InMemoryReferralStore`

#### Returns

`InMemoryReferralStore`

## Methods

### addBudgetReservation()

> **addBudgetReservation**(`programId`, `version`, `amount`): `Promise`\<`void`\>

#### Parameters

##### programId

`string`

##### version

`number`

##### amount

`string`

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`addBudgetReservation`](/api/referral-core/src/interfaces/referraltx/#addbudgetreservation)

---

### compareAndSetAttribution()

> **compareAndSetAttribution**(`attributionId`, `expected`, `next`): `Promise`\<[`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)\>

#### Parameters

##### attributionId

`string`

##### expected

readonly [`ReferralAttributionState`](/api/referral-core/src/type-aliases/referralattributionstate/)[]

##### next

[`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)

#### Returns

`Promise`\<[`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`compareAndSetAttribution`](/api/referral-core/src/interfaces/referraltx/#compareandsetattribution)

---

### compareAndSetBenefitIntent()

> **compareAndSetBenefitIntent**(`intentId`, `expected`, `patch`, `now`, `expectedAttempt?`): `Promise`\<[`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/)\>

Atomically checks status and, when supplied, the attempt (missing stored attempt is zero).

#### Parameters

##### intentId

`string`

##### expected

readonly [`ReferralBenefitIntentStatus`](/api/referral-core/src/type-aliases/referralbenefitintentstatus/)[]

##### patch

###### accountRef?

`string`

###### fulfillmentAttempt?

`number`

###### reason?

`string`

###### receipt?

`string`

###### returnOperation?

\{ `actorId`: `string`; `failureReason?`: `string`; `idempotencyKey`: `string`; `policy`: `string`; `reason`: `string`; `receipt?`: `string`; `status`: `"unknown"` \| `"returned"` \| `"returning"`; \}

###### returnOperation.actorId

`string`

###### returnOperation.failureReason?

`string`

###### returnOperation.idempotencyKey

`string`

###### returnOperation.policy

`string`

###### returnOperation.reason

`string`

###### returnOperation.receipt?

`string`

###### returnOperation.status

`"unknown"` \| `"returned"` \| `"returning"`

###### status

[`ReferralBenefitIntentStatus`](/api/referral-core/src/type-aliases/referralbenefitintentstatus/)

##### now

`Date`

##### expectedAttempt?

`number`

#### Returns

`Promise`\<[`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/)\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`compareAndSetBenefitIntent`](/api/referral-core/src/interfaces/referraltx/#compareandsetbenefitintent)

---

### countClicks()

> **countClicks**(`linkId`): `Promise`\<`number`\>

#### Parameters

##### linkId

`string`

#### Returns

`Promise`\<`number`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`countClicks`](/api/referral-core/src/interfaces/referraltx/#countclicks)

---

### countClicksForProgram()

> **countClicksForProgram**(`programId`): `Promise`\<`number`\>

#### Parameters

##### programId

`string`

#### Returns

`Promise`\<`number`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`countClicksForProgram`](/api/referral-core/src/interfaces/referraltx/#countclicksforprogram)

---

### countFunnelAttributions()

> **countFunnelAttributions**(`programId`, `familyId?`): `Promise`\<`Pick`\<[`ReferralFunnelCounts`](/api/referral-core/src/type-aliases/referralfunnelcounts/), `"qualified"` \| `"fulfilled"` \| `"claims"`\>\>

Counts all matching claims, stored qualifications, and fulfilled states in one read. Held rows are excluded.

#### Parameters

##### programId

`string`

##### familyId?

`string`

#### Returns

`Promise`\<`Pick`\<[`ReferralFunnelCounts`](/api/referral-core/src/type-aliases/referralfunnelcounts/), `"qualified"` \| `"fulfilled"` \| `"claims"`\>\>

#### Implementation of

[`ReferralStore`](/api/referral-core/src/interfaces/referralstore/).[`countFunnelAttributions`](/api/referral-core/src/interfaces/referralstore/#countfunnelattributions)

---

### countSubjectReceipts()

> **countSubjectReceipts**(`familyId`, `benefitCycleId`, `subject`, `states`): `Promise`\<`number`\>

Locks this family/cycle/subject's receipt admission until transaction end,
then counts from a fresh committed snapshot. Qualification must retain the
lock through its state transition and benefit intent writes. Callers that
count multiple subjects acquire them in stable fingerprint order.

#### Parameters

##### familyId

`string`

##### benefitCycleId

`string`

##### subject

[`ReferralSubject`](/api/referral-core/src/type-aliases/referralsubject/)

##### states

readonly [`ReferralAttributionState`](/api/referral-core/src/type-aliases/referralattributionstate/)[]

#### Returns

`Promise`\<`number`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`countSubjectReceipts`](/api/referral-core/src/interfaces/referraltx/#countsubjectreceipts)

---

### getAttribution()

> **getAttribution**(`attributionId`): `Promise`\<[`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/) \| `null`\>

Serializes lifecycle and benefit return-operation reads/writes until the transaction ends.

#### Parameters

##### attributionId

`string`

#### Returns

`Promise`\<[`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/) \| `null`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`getAttribution`](/api/referral-core/src/interfaces/referraltx/#getattribution)

---

### getBenefitIntent()

> **getBenefitIntent**(`intentId`): `Promise`\<[`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/) \| `null`\>

#### Parameters

##### intentId

`string`

#### Returns

`Promise`\<[`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/) \| `null`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`getBenefitIntent`](/api/referral-core/src/interfaces/referraltx/#getbenefitintent)

---

### getBenefitIntentByLogicalKey()

> **getBenefitIntentByLogicalKey**(`logicalKey`): `Promise`\<[`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/) \| `null`\>

#### Parameters

##### logicalKey

`string`

#### Returns

`Promise`\<[`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/) \| `null`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`getBenefitIntentByLogicalKey`](/api/referral-core/src/interfaces/referraltx/#getbenefitintentbylogicalkey)

---

### getFirstAttributionForRecipient()

> **getFirstAttributionForRecipient**(`familyId`, `recipient`): `Promise`\<[`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/) \| `null`\>

First-valid lookup: the earliest claimed attribution for a recipient in a family.

#### Parameters

##### familyId

`string`

##### recipient

[`ReferralSubject`](/api/referral-core/src/type-aliases/referralsubject/)

#### Returns

`Promise`\<[`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/) \| `null`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`getFirstAttributionForRecipient`](/api/referral-core/src/interfaces/referraltx/#getfirstattributionforrecipient)

---

### getLink()

> **getLink**(`linkId`): `Promise`\<[`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/) \| `null`\>

#### Parameters

##### linkId

`string`

#### Returns

`Promise`\<[`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/) \| `null`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`getLink`](/api/referral-core/src/interfaces/referraltx/#getlink)

---

### getLinkByTokenHash()

> **getLinkByTokenHash**(`tokenHash`): `Promise`\<[`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/) \| `null`\>

#### Parameters

##### tokenHash

`string`

#### Returns

`Promise`\<[`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/) \| `null`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`getLinkByTokenHash`](/api/referral-core/src/interfaces/referraltx/#getlinkbytokenhash)

---

### getProgram()

> **getProgram**(`programId`, `version`): `Promise`\<[`ReferralProgramDefinition`](/api/referral-core/src/type-aliases/referralprogramdefinition/) \| `null`\>

#### Parameters

##### programId

`string`

##### version

`number`

#### Returns

`Promise`\<[`ReferralProgramDefinition`](/api/referral-core/src/type-aliases/referralprogramdefinition/) \| `null`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`getProgram`](/api/referral-core/src/interfaces/referraltx/#getprogram)

---

### latestProgramVersion()

> **latestProgramVersion**(`programId`): `Promise`\<`number` \| `null`\>

#### Parameters

##### programId

`string`

#### Returns

`Promise`\<`number` \| `null`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`latestProgramVersion`](/api/referral-core/src/interfaces/referraltx/#latestprogramversion)

---

### listAttributions()

> **listAttributions**(`filter`): `Promise`\<readonly [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)[]\>

#### Parameters

##### filter

[`ListAttributionsFilter`](/api/referral-core/src/type-aliases/listattributionsfilter/)

#### Returns

`Promise`\<readonly [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)[]\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`listAttributions`](/api/referral-core/src/interfaces/referraltx/#listattributions)

---

### listAttributionsForRecipient()

> **listAttributionsForRecipient**(`familyId`, `recipient`): `Promise`\<readonly [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)[]\>

#### Parameters

##### familyId

`string`

##### recipient

[`ReferralSubject`](/api/referral-core/src/type-aliases/referralsubject/)

#### Returns

`Promise`\<readonly [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)[]\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`listAttributionsForRecipient`](/api/referral-core/src/interfaces/referraltx/#listattributionsforrecipient)

---

### listAttributionsPage()

> **listAttributionsPage**(`filter`): `Promise`\<[`ReferralAttributionPage`](/api/referral-core/src/type-aliases/referralattributionpage/)\>

Live keyset scan ordered by immutable attribution ID in Unicode code point order.

#### Parameters

##### filter

[`ListAttributionsPageFilter`](/api/referral-core/src/type-aliases/listattributionspagefilter/)

#### Returns

`Promise`\<[`ReferralAttributionPage`](/api/referral-core/src/type-aliases/referralattributionpage/)\>

#### Implementation of

[`ReferralStore`](/api/referral-core/src/interfaces/referralstore/).[`listAttributionsPage`](/api/referral-core/src/interfaces/referralstore/#listattributionspage)

---

### listAudits()

> **listAudits**(): `Promise`\<readonly [`ReferralAuditEntry`](/api/referral-core/src/type-aliases/referralauditentry/)[]\>

Test and console support: read-only audit trail in insertion order.

#### Returns

`Promise`\<readonly [`ReferralAuditEntry`](/api/referral-core/src/type-aliases/referralauditentry/)[]\>

---

### listBenefitIntents()

> **listBenefitIntents**(`filter`): `Promise`\<readonly [`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/)[]\>

#### Parameters

##### filter

[`ListBenefitIntentsFilter`](/api/referral-core/src/type-aliases/listbenefitintentsfilter/)

#### Returns

`Promise`\<readonly [`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/)[]\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`listBenefitIntents`](/api/referral-core/src/interfaces/referraltx/#listbenefitintents)

---

### listBenefitIntentsForAttribution()

> **listBenefitIntentsForAttribution**(`attributionId`): `Promise`\<readonly [`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/)[]\>

#### Parameters

##### attributionId

`string`

#### Returns

`Promise`\<readonly [`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/)[]\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`listBenefitIntentsForAttribution`](/api/referral-core/src/interfaces/referraltx/#listbenefitintentsforattribution)

---

### listLinks()

> **listLinks**(`filter`): `Promise`\<readonly [`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/)[]\>

#### Parameters

##### filter

[`ListReferralLinksFilter`](/api/referral-core/src/type-aliases/listreferrallinksfilter/)

#### Returns

`Promise`\<readonly [`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/)[]\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`listLinks`](/api/referral-core/src/interfaces/referraltx/#listlinks)

---

### readBudgetReserved()

> **readBudgetReserved**(`programId`, `version`): `Promise`\<`string`\>

#### Parameters

##### programId

`string`

##### version

`number`

#### Returns

`Promise`\<`string`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`readBudgetReserved`](/api/referral-core/src/interfaces/referraltx/#readbudgetreserved)

---

### recordAudit()

> **recordAudit**(`entry`): `Promise`\<`void`\>

#### Parameters

##### entry

[`ReferralAuditEntry`](/api/referral-core/src/type-aliases/referralauditentry/)

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`recordAudit`](/api/referral-core/src/interfaces/referraltx/#recordaudit)

---

### recordClick()

> **recordClick**(`linkId`, `occurredAt`): `Promise`\<`void`\>

#### Parameters

##### linkId

`string`

##### occurredAt

`Date`

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`recordClick`](/api/referral-core/src/interfaces/referraltx/#recordclick)

---

### releaseBudgetReservation()

> **releaseBudgetReservation**(`programId`, `version`, `amount`): `Promise`\<`void`\>

#### Parameters

##### programId

`string`

##### version

`number`

##### amount

`string`

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`releaseBudgetReservation`](/api/referral-core/src/interfaces/referraltx/#releasebudgetreservation)

---

### revokeLink()

> **revokeLink**(`linkId`, `revokedAt`): `Promise`\<[`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/)\>

#### Parameters

##### linkId

`string`

##### revokedAt

`Date`

#### Returns

`Promise`\<[`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/)\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`revokeLink`](/api/referral-core/src/interfaces/referraltx/#revokelink)

---

### saveAttribution()

> **saveAttribution**(`attribution`, `fingerprint`): `Promise`\<\{ `attribution`: [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/); `created`: `boolean`; \}\>

Persists an attribution. A known id with an identical fingerprint replays
as `{ created: false }`; a different payload under the same id is a
duplicate-claim conflict.

#### Parameters

##### attribution

[`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)

##### fingerprint

`string`

#### Returns

`Promise`\<\{ `attribution`: [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/); `created`: `boolean`; \}\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`saveAttribution`](/api/referral-core/src/interfaces/referraltx/#saveattribution)

---

### saveBenefitIntent()

> **saveBenefitIntent**(`intent`): `Promise`\<\{ `created`: `boolean`; `intent`: [`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/); \}\>

Persists a benefit intent; logical keys are unique per side.

#### Parameters

##### intent

[`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/)

#### Returns

`Promise`\<\{ `created`: `boolean`; `intent`: [`ReferralBenefitIntent`](/api/referral-core/src/type-aliases/referralbenefitintent/); \}\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`saveBenefitIntent`](/api/referral-core/src/interfaces/referraltx/#savebenefitintent)

---

### saveLink()

> **saveLink**(`link`): `Promise`\<\{ `created`: `boolean`; `link`: [`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/); \}\>

Persists a link; token hashes are unique. Replays return `{ created: false }`.

#### Parameters

##### link

[`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/)

#### Returns

`Promise`\<\{ `created`: `boolean`; `link`: [`ReferralLink`](/api/referral-core/src/type-aliases/referrallink/); \}\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`saveLink`](/api/referral-core/src/interfaces/referraltx/#savelink)

---

### saveProgram()

> **saveProgram**(`program`): `Promise`\<\{ `created`: `boolean`; \}\>

Persists a registered program. The same `(id, version)` and registration
fields replay as `{ created: false }`, preserving the original
`registeredAt`. Changes to any other field are a conflict.

#### Parameters

##### program

[`ReferralProgramDefinition`](/api/referral-core/src/type-aliases/referralprogramdefinition/)

#### Returns

`Promise`\<\{ `created`: `boolean`; \}\>

#### Implementation of

[`ReferralTx`](/api/referral-core/src/interfaces/referraltx/).[`saveProgram`](/api/referral-core/src/interfaces/referraltx/#saveprogram)

---

### transact()

> **transact**\<`T`\>(`work`): `Promise`\<`T`\>

#### Type Parameters

##### T

`T`

#### Parameters

##### work

(`tx`) => `Promise`\<`T`\>

#### Returns

`Promise`\<`T`\>

#### Implementation of

[`ReferralStore`](/api/referral-core/src/interfaces/referralstore/).[`transact`](/api/referral-core/src/interfaces/referralstore/#transact)
