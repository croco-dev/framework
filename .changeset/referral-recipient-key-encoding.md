---
"@croco/referral-drizzle": patch
---

- fix(referral-drizzle): keep distinct recipients on distinct first-valid ownership keys when an identifier contains `|`. Keys for identifiers without `|` are unchanged. Attributions stored earlier for a recipient with `|` in an identifier no longer count as that recipient's first-valid claim.
