import { createHash } from "node:crypto";
import { DataConfigProblem } from "./DataConfigProblem";

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return JSON.stringify(value);
  throw new DataConfigProblem("unsupported-value", "Declarations must contain finite JSON values.");
}
export const hashText = (value: string): string => createHash("sha256").update(value).digest("hex");
export const hash = (value: unknown): string => hashText(canonical(value));
