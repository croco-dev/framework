import type { ArgsDef } from "citty";

export const GLOBAL_OPTIONS = {
  cwd: {
    type: "string",
    description: "Working directory",
  },
  dryRun: {
    type: "boolean",
    description: "Preview changes without writing files",
  },
  overwrite: {
    type: "boolean",
    description: "Overwrite existing files",
  },
} satisfies ArgsDef;

export const CONTRACTS_DIFF_OPTIONS = {
  cwd: GLOBAL_OPTIONS.cwd,
  baseline: {
    type: "string",
    description: "Stable ContractGraph snapshot JSON to compare against",
  },
  "current-snapshot": {
    type: "string",
    description: "Current snapshot input; mutually exclusive with controller input",
  },
  controllers: {
    type: "string",
    description: "Current controller glob; mutually exclusive with --current-snapshot",
  },
  json: {
    type: "boolean",
    description: "Print a machine-readable diff report",
  },
  out: {
    type: "string",
    description: "Write the diff report JSON to a file",
  },
  "strict-schemas": {
    type: "boolean",
    description: "Require response, body, and named parameter schemas in controller mode",
  },
} as const;

export const DI_CHECK_FILE_OPTIONS: ReadonlySet<string> = new Set(["--manifest", "--out"]);

export function isDiCheckOptionValue(value: string | undefined): value is string {
  return Boolean(value && !value.startsWith("--") && value !== "-h");
}
