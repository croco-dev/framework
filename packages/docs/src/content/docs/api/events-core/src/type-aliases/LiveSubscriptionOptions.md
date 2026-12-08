---
editUrl: false
next: false
prev: false
title: "LiveSubscriptionOptions"
---

> **LiveSubscriptionOptions** = `object`

## Properties

### after?

> `readonly` `optional` **after?**: `string`

Start immediately after this cursor. Omit it to receive only new updates.

---

### signal

> `readonly` **signal**: `AbortSignal`

Ends delivery when the connection closes, the session expires, or permission is revoked.
