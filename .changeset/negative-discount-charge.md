---
"@croco/promotions-core": patch
---

Reject negative charges in `quoteDiscount` with `InvalidOfferPolicyProblem` instead of returning a negative discount. Zero and positive charges retain their existing behavior.
