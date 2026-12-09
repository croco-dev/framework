import { WarehouseContractError } from "@croco/warehouse-core";
import { expect, it } from "vitest";
import { performanceRequestFailure } from "../performanceRequestFailure";

it.each(["WAREHOUSE_READ_LIMIT", "WAREHOUSE_READ_BYTES"])(
  "maps the %s budget failure to HTTP 413 for reports",
  (code) => {
    const error = new WarehouseContractError(code, "private path");
    expect(performanceRequestFailure("report", error)).toEqual({ code, status: 413 });
    expect(performanceRequestFailure("ingest", error)).toEqual({ code, status: 503 });
  },
);

it("maps connection failures to HTTP 503 and omits private messages", () => {
  const code = "ECONNREFUSED";
  const error = Object.assign(new Error("private connection string"), { code });
  expect(performanceRequestFailure("report", error)).toEqual({ code, status: 503 });
  expect(performanceRequestFailure("report", new Error("private query body"))).toEqual({
    code: "unexpected",
    status: 503,
  });
});
