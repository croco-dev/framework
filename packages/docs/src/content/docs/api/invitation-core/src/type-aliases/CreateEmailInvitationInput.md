---
editUrl: false
next: false
prev: false
title: "CreateEmailInvitationInput"
---

> **CreateEmailInvitationInput** = `object`

초대 생성, 수락, 취소, 재전송에 사용하는 입력 타입입니다.

## Properties

### email

> **email**: `string`

---

### expiresInDays?

> `optional` **expiresInDays?**: `number`

Positive integer number of calendar days. Fractional days are not supported.

---

### idempotencyKey

> **idempotencyKey**: `string`

---

### inviterId

> **inviterId**: `string`

---

### role

> **role**: [`MembershipRole`](/api/membership-core/src/type-aliases/membershiprole/)

---

### tenantId

> **tenantId**: `string`
