---
"@croco/invitation-core": minor
---

**Breaking:** `InvitationManager.revokeInvitation` and `InvitationManager.resendInvitation` now require the caller's tenant and act only on invitations of that tenant. Previously they looked up the invitation by ID alone, so a caller could revoke another tenant's invitation, or resend it and receive a new join token for that tenant. An invitation ID that belongs to another tenant is now rejected with the same `INVITATION_NOT_FOUND` Problem as a missing ID, and the invitation is left unchanged.

Both methods take an input object, like the other `InvitationManager` commands:

```ts
// Before
await manager.revokeInvitation(invitationId);
await manager.resendInvitation(invitationId, idempotencyKey);

// After
await manager.revokeInvitation({ tenantId, invitationId });
await manager.resendInvitation({ tenantId, invitationId, idempotencyKey });
```

Pass the tenant of the authenticated caller, not the tenant read from the stored invitation. The new `RevokeInvitationInput` and `ResendInvitationInput` types are exported from the package root.
