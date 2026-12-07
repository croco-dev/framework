---
editUrl: false
next: false
prev: false
title: "RetentionPolicyCheck"
---

> **RetentionPolicyCheck** = `object`

Retention timestamps accept a Date, an ISO calendar date at midnight UTC,
or an ISO-style date-time with an explicit UTC offset.

## Properties

### audit

> `readonly` **audit**: [`DataSubjectRequestAuditEvidence`](/api/governance-core/src/type-aliases/datasubjectrequestauditevidence/)

---

### policyId

> `readonly` **policyId**: `string`

---

### requestedAt

> `readonly` **requestedAt**: `Date` \| `string`

---

### resourceKind

> `readonly` **resourceKind**: `string`

---

### retainedUntil

> `readonly` **retainedUntil**: `Date` \| `string`

---

### subjectId

> `readonly` **subjectId**: `string`

---

### subjectType

> `readonly` **subjectType**: `string`
