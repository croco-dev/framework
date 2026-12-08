---
"@croco/billing-polar": patch
---

Start the retry delay when a Polar usage submission fails, so a slow response does not trigger an immediate resend. Start each journal lease when its event is claimed.
