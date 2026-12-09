import { MetricReadProblem } from "@croco/metrics-core/runtime";
import { WarehouseContractError } from "@croco/warehouse-core";

export function performanceRequestFailure(
  operation: "request" | "report" | "ingest",
  error: unknown,
): { code: string; status: 413 | 503 } {
  const code = safeDiagnosticCode(error);
  const budgetExceeded =
    operation === "report" &&
    [
      "metrics-core/result-budget-exceeded",
      "WAREHOUSE_READ_LIMIT",
      "WAREHOUSE_READ_BYTES",
    ].includes(code);
  return { code, status: budgetExceeded ? 413 : 503 };
}

function safeDiagnosticCode(error: unknown): string {
  if (error instanceof MetricReadProblem || error instanceof WarehouseContractError)
    return error.code;
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    const code = error.code;
    if (/^[0-9A-Z]{5}$/.test(code) || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"].includes(code))
      return code;
  }
  return "unexpected";
}
