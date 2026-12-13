---
"@croco/frontend-react": patch
---

Give each page experience observation its own retry limit so earlier failures cannot exhaust retries for new events. `status().attempts` reports failed sends for the first queued observation, or zero when the queue is empty.
