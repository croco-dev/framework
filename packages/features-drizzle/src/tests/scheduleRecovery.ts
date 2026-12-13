import { expect, it, vi } from "vitest";
import { ExecutionManagerImpl, type Execution } from "@croco/execution-core";
import { PolicyReleaseService } from "@croco/features-core";
import {
  ScheduledPolicyPublisher,
  type PolicyScheduleLookup,
  type PolicyPublishCommand,
} from "../index";

type Banner = { message: string };

function executionManager(clock: () => Date) {
  const rows = new Map<string, Execution>();
  return new ExecutionManagerImpl(
    {
      async create(input) {
        const row: Execution = {
          ...input,
          id: String(rows.size + 1),
          createdAt: clock(),
          status: "pending",
          attempts: 0,
          maxAttempts: input.maxAttempts ?? 1,
        };
        rows.set(row.id, row);
        return row;
      },
      async findById(id) {
        return rows.get(id) ?? null;
      },
      async findByIdempotencyKey(key) {
        return [...rows.values()].find((row) => row.idempotencyKey === key) ?? null;
      },
      async updateIfStatus(id, status, changes) {
        const row = rows.get(id);
        if (row?.status !== status) return null;
        const updated = { ...row, ...changes };
        rows.set(id, updated);
        return updated;
      },
      update: vi.fn(),
      mergeCheckpoint: vi.fn(),
      list: vi.fn(),
      listRunning: vi.fn(),
      delete: vi.fn(),
    },
    { clock },
  );
}

async function setup(store: PolicyScheduleLookup<Banner>) {
  let now = new Date("2026-09-29T11:00:00.000Z");
  const clock = () => now;
  const service = new PolicyReleaseService({ store, clock: { now: clock } });
  const target = {
    policyId: "banner-copy",
    scope: { app: "banner", environment: "test", tenantId: "tenant-1" },
    actor: { id: "operator" },
    reason: "Launch reviewed copy",
  };
  service.registerPolicy<Banner>({
    id: target.policyId,
    schemaVersion: "1",
    codeRegistrationId: "banner-copy-v1",
    schema: {
      version: "1",
      validate: (value) => typeof value === "object" && value !== null && "message" in value,
    },
    fieldDescriptors: [],
    evaluate: (value) => value,
  });
  const draft = await service.createDraft({ ...target, value: { message: "Hello" } });
  const review = await service.review({ ...target, expectedRevision: draft.revision });
  const publish = vi.fn((input: PolicyPublishCommand<Banner>) => service.publish<Banner>(input));
  const publisher = new ScheduledPolicyPublisher({
    store,
    executionManager: executionManager(clock),
    publish,
    now: clock,
  });
  const scheduled = await publisher.schedule({
    ...target,
    expectedRevision: review.revision,
    reviewHash: review.hash,
    idempotencyKey: "schedule",
    effectiveAt: "2026-09-29T12:00:00.000Z",
  });
  publish.mockClear();
  now = new Date(scheduled.effectiveAt);
  const deliver = (deliveryId: string) =>
    publisher.handleVerifiedDelivery({ scheduleId: scheduled.id, deliveryId });
  return { publisher, publish, scheduled, deliver, now };
}

export function scheduleRecoveryTests(createStore: () => PolicyScheduleLookup<Banner>) {
  it("recovers a failed schedule and publishes once on the second attempt", async () => {
    const { publisher, publish, scheduled, deliver } = await setup(createStore());
    const failure = new Error("temporary outage");
    publish.mockRejectedValueOnce(failure);
    await expect(deliver("first")).rejects.toBe(failure);
    expect(await publisher.recoverDue()).toMatchObject([
      { schedule: { id: scheduled.id, state: "failed" }, executionId: scheduled.executionId },
    ]);
    expect(await deliver("retry")).toMatchObject({
      state: "completed",
      receipt: { status: "published" },
      executionId: scheduled.executionId,
    });
    expect(await publisher.recoverDue()).toEqual([]);
    expect(await deliver("replay")).toMatchObject({ state: "duplicate" });
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("leaves a live lease and a cancelled schedule alone", async () => {
    const store = createStore();
    const { publisher, publish, scheduled, deliver, now } = await setup(store);
    expect(await store.claimSchedule(scheduled.id, "peer", now, 1000)).toMatchObject({
      state: "claimed",
    });
    expect(await publisher.recoverDue()).toEqual([]);
    expect(await deliver("busy")).toMatchObject({ state: "duplicate" });
    now.setTime(now.getTime() + 1000);
    expect(await store.listDueSchedules(now)).toMatchObject([{ id: scheduled.id }]);
    expect(await store.claimSchedule(scheduled.id, "next", now, 1000)).toMatchObject({
      claimedBy: "next",
    });
    await store.cancelSchedule(scheduled.id, now, "withdrawn");
    expect(await publisher.recoverDue()).toEqual([]);
    expect(await deliver("cancelled")).toMatchObject({
      state: "duplicate",
      schedule: { state: "cancelled" },
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not publish beyond the execution retry budget", async () => {
    const { publish, deliver } = await setup(createStore());
    const failure = new Error("continued outage");
    publish.mockRejectedValue(failure);
    for (const id of ["first", "second", "third"]) await expect(deliver(id)).rejects.toBe(failure);
    await expect(deliver("fourth")).rejects.toMatchObject({
      code: "execution/max-retries-exceeded",
    });
    expect(publish).toHaveBeenCalledTimes(3);
  });
}
