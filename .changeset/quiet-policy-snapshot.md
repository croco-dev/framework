---
"@croco/features-core": major
---

Capture policy callbacks and field options at registration. Policy, schema and field methods now run on copies. Move any use of JavaScript private fields on those objects into a separate helper and read options through ordinary methods on the descriptor.
