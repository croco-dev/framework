---
"@croco/cli": patch
---

`croco contracts diff` rejects unknown and malformed options before reading snapshots or loading controllers. Use `--strict-schemas` as a standalone flag. The command also rejects unused `--dryRun` and `--overwrite` flags.
