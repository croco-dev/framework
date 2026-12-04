import { describe, expect, it, vi } from "vitest";
import { applyOperationPlan } from "../libs/OperationDriver";
import type { MigrationOperation, OperationDriver } from "../libs/OperationDriver";

const capture: MigrationOperation<string> = {
  id: "capture",
  artifactHash: "first-artifact",
  target: "reporting",
  owner: "warehouse",
  dependencies: [],
  mode: "transactional",
  preconditions: "before",
  postconditions: "captured",
  recovery: "rollback",
};
const publish: MigrationOperation<string> = {
  ...capture,
  id: "publish",
  artifactHash: "second-artifact",
  dependencies: [capture.id],
  mode: "async",
  preconditions: "captured",
  postconditions: "published",
  recovery: "manual-reconcile",
};

describe("applyOperationPlan", () => {
  it("refuses an unsupported later operation before executing an earlier one", async () => {
    const applyOrReconcile = vi.fn<OperationDriver<string>["applyOrReconcile"]>();
    await expect(
      applyOperationPlan(
        { id: "reviewed", operations: [capture, publish] },
        {
          modes: ["transactional"],
          applyOrReconcile,
        },
      ),
    ).rejects.toMatchObject({ reason: "unsupported-operation-mode" });
    expect(applyOrReconcile).not.toHaveBeenCalled();
  });

  it("stops at a submitted operation and does not run dependent work", async () => {
    const applyOrReconcile = vi.fn<OperationDriver<string>["applyOrReconcile"]>();
    applyOrReconcile.mockResolvedValueOnce({
      planId: "reviewed",
      operationId: capture.id,
      expectedHash: capture.artifactHash,
      attempt: 1,
      state: "verified",
      verifiedAt: "2026-12-03T12:00:00.000Z",
    });
    applyOrReconcile.mockResolvedValueOnce({
      planId: "reviewed",
      operationId: publish.id,
      expectedHash: publish.artifactHash,
      attempt: 2,
      state: "submitted",
      providerRef: "job-14",
    });
    const result = await applyOperationPlan(
      {
        id: "reviewed",
        operations: [
          capture,
          publish,
          {
            ...capture,
            id: "notify",
            dependencies: [publish.id],
          },
        ],
      },
      { modes: ["transactional", "async"], applyOrReconcile },
    );
    expect(result.state).toBe("incomplete");
    expect(result.receipts.map(({ state }) => state)).toEqual(["verified", "submitted"]);
    expect(applyOrReconcile).toHaveBeenCalledTimes(2);
  });
});
