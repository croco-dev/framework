---
"@croco/admin-core": patch
"@croco/referral-core": minor
---

Show Return benefit in the referral console when a completed or partially fulfilled attribution has a returnable grant. Snapshot sources can pass the result of `ReferralService.hasReturnableBenefit` to `createReferralConsoleAttributionView`. Without that evidence, the console omits the action. Return permission and command-time validation are unchanged.
