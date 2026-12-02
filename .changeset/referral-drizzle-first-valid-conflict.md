---
"@croco/referral-drizzle": patch
---

Keep the losing referral claim on hold when PostgreSQL reports a first-valid ownership conflict through Drizzle. Other database errors still surface as persistence failures.
