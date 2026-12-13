---
"@croco/features-core": major
---

Capture policy callbacks and field options at registration. Field methods now run on a descriptor copy. Move any use of the descriptor’s JavaScript private fields into a separate helper and read options through ordinary methods on the descriptor.
