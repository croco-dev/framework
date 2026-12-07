---
"@croco/governance-core": patch
---

Reject retention date-times without a UTC offset so deletion decisions are consistent across server time zones. Date-only values still represent midnight UTC.
