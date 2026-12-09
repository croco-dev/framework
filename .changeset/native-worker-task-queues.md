---
"@croco/preset-cloudflare": minor
"@croco/problems-core": patch
"@croco/tasks-core": minor
"create-croco-app": minor
---

Cloudflare Workers can publish and consume tasks through native Queue bindings. Generated Cloudflare SaaS projects include an opt-in Wrangler environment for task delivery, retries and a dead-letter queue.

Task execution options can observe whether the runner completed the task or replayed its stored result.

`CLOUDFLARE_TASK_QUEUE_PUBLISH_UNCONFIRMED` requires reconciliation before publication can be attempted again.
