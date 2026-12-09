---
"@croco/problems-core": patch
"@croco/telemetry-sdk-node": patch
---

Reject invalid `TelemetryRuntime.forceFlush()` timeouts with a configuration Problem before export. Omitted timeouts still default to 30 seconds.

The Problem registry documents how to recover from `telemetry-sdk-node/force-flush-timeout-invalid`.
