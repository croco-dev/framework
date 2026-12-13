---
"@croco/engagement-core": patch
---

Store normalized campaign message data and reuse it across broadcast retries. Upgrade broadcast workers before snapshot writers so older workers do not repeat transforms.
