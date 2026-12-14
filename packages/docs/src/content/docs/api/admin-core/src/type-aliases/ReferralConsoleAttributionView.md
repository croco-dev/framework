---
editUrl: false
next: false
prev: false
title: "ReferralConsoleAttributionView"
---

> **ReferralConsoleAttributionView** = `object`

## Properties

### claimedAt

> `readonly` **claimedAt**: `Date`

---

### cycleIndex

> `readonly` **cycleIndex**: `number`

---

### hasReturnableBenefit?

> `readonly` `optional` **hasReturnableBenefit?**: `boolean`

Return eligibility read by the authorized snapshot source; missing evidence does not enable the action.

---

### holdReason?

> `readonly` `optional` **holdReason?**: [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)\[`"holdReason"`\]

---

### id

> `readonly` **id**: `string`

---

### linkId

> `readonly` **linkId**: `string`

---

### programId

> `readonly` **programId**: `string`

---

### programVersion

> `readonly` **programVersion**: `number`

---

### recipient

> `readonly` **recipient**: [`ReferralConsoleSubjectView`](/api/admin-core/src/type-aliases/referralconsolesubjectview/) \| `null`

---

### referrer

> `readonly` **referrer**: [`ReferralConsoleSubjectView`](/api/admin-core/src/type-aliases/referralconsolesubjectview/)

---

### rejectReason?

> `readonly` `optional` **rejectReason?**: [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)\[`"rejectReason"`\]

---

### state

> `readonly` **state**: [`ReferralAttribution`](/api/referral-core/src/type-aliases/referralattribution/)\[`"state"`\]

---

### updatedAt

> `readonly` **updatedAt**: `Date`
