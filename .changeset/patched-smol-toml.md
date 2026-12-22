---
"create-croco-app": patch
---

Parse generated infrastructure TOML with smol-toml 1.9.1, which removes the quadratic-time key parsing path (GHSA-r4xh-jqrq-34v2).
