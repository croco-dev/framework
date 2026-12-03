---
"@croco/onboarding-core": patch
---

Keep in-memory onboarding progress separate for each tenant, user, and onboarding ID, including IDs that contain colons. The store conformance suite checks that distinct identities keep independent progress.
