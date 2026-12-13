import { assert, describe, expect, it, vi } from "vitest";
import {
  InMemoryPolicyReleaseStore,
  PolicyReleaseService,
  PolicyAuthorizationProblem,
  PolicyIdempotencyConflictProblem,
  PolicyInvalidTransitionProblem,
  PolicyRegistrationMissingProblem,
  PolicyRegistrationConflictProblem,
  PolicyRevisionConflictProblem,
  PolicyStaleReviewProblem,
  PolicyValidationFailedProblem,
} from "../index";
import type { ParameterizedPolicy } from "../index";
const scope = { app: "checkout", environment: "production", tenantId: "tenant-a" };
const actor = { id: "operator" };
const target = { policyId: "limit", scope, actor, reason: "Approved operating limit" };
const policy: ParameterizedPolicy<number> = {
  id: "limit",
  schemaVersion: "1",
  codeRegistrationId: "limit:v1",
  schema: { version: "1", validate: (value) => typeof value === "number" && value >= 0 },
  fieldDescriptors: [
    {
      id: "limit",
      label: "Limit",
      input: "number",
      read: (value) => value,
      write: (_value, next) => next as number,
    },
  ],
  evaluate: (value, context) => Number(context.amount) <= value,
};
function setup() {
  let time = new Date("2026-01-01T00:00:00.000Z");
  const store = new InMemoryPolicyReleaseStore();
  const service = new PolicyReleaseService({ store, clock: { now: () => time } });
  service.registerPolicy(policy);
  return {
    service,
    store,
    advance: () => {
      time = new Date("2026-01-01T01:00:00.000Z");
    },
  };
}
async function reviewed(service: PolicyReleaseService) {
  const draft = await service.createDraft({ ...target, value: 100 });
  return service.review({ ...target, expectedRevision: draft.revision });
}
type TypedContext = { readonly amount: number };
type TypedDecision = { readonly allowed: boolean };
const typedPolicy: ParameterizedPolicy<number, TypedContext, TypedDecision> = {
  ...policy,
  evaluate: (value, context) => ({ allowed: context.amount <= value }),
};

describe("PolicyReleaseService", () => {
  it.each(["plain", "class"])(
    "isolates selected options returned by a %s descriptor",
    async (kind) => {
      const service = new PolicyReleaseService();
      const field = {
        id: "limit",
        label: "Limit",
        input: "select" as const,
        options: [{ value: "100", label: "One hundred" }],
        read(value: number) {
          return this.options.find((option) => option.value === String(value));
        },
        write(value: number, next: unknown) {
          return this.options.some((option) => option.value === next) ? Number(next) : value;
        },
      };
      class SelectField {
        readonly id = field.id;
        readonly label = field.label;
        readonly input = field.input;
        readonly options = field.options;
        readonly read = field.read;
        readonly write = field.write;
      }
      service.registerPolicy({
        ...policy,
        fieldDescriptors: [kind === "plain" ? field : new SelectField()],
      });
      field.options.splice(0, 1, { value: "999", label: "Replacement" });
      const draft = await service.createDraft({ ...target, value: 50 });
      const edited = await service.updateDraftField({
        ...target,
        expectedRevision: draft.revision,
        descriptorId: "limit",
        value: "100",
      });
      expect(edited.value).toBe(100);
      const registered = service.getRegistration<number>("limit")?.fieldDescriptors[0];
      assert(registered);
      expect(registered.read(999)).toBeUndefined();
      expect(registered.write(100, "999")).toBe(100);
      const selected = registered.read(100);
      assert(selected && typeof selected === "object");
      Object.assign(selected, { label: "Changed" });
      const fresh = service.getRegistration<number>("limit")?.fieldDescriptors[0];
      expect(fresh?.options?.[0]?.label).toBe("One hundred");
      expect(fresh?.read(100)).toMatchObject({ label: "One hundred" });
    },
  );

  it("captures plain validation settings without exposing them in metadata", async () => {
    const schema = {
      version: "1",
      ceiling: 100,
      validate(value: unknown) {
        return typeof value === "number" && value <= this.ceiling;
      },
    };
    const service = new PolicyReleaseService();
    const definition = service.registerPolicy({ ...policy, schema });
    schema.ceiling = 200;
    expect(definition.schema).not.toHaveProperty("ceiling");
    expect(definition.schema.validate(100)).toBe(true);
    await expect(service.createDraft({ ...target, value: 101 })).rejects.toBeInstanceOf(
      PolicyValidationFailedProblem,
    );
    await expect(service.createDraft({ ...target, value: 100 })).resolves.toMatchObject({
      value: 100,
    });
  });

  it("validates against the registered class schema version", async () => {
    class VersionedSchema {
      version = "1";
      validate(value: unknown) {
        return value === Number(this.version);
      }
    }
    const service = new PolicyReleaseService();
    const schema = new VersionedSchema();
    service.registerPolicy({ ...policy, schema });
    schema.version = "2";
    await expect(service.createDraft({ ...target, value: 2 })).rejects.toBeInstanceOf(
      PolicyValidationFailedProblem,
    );
    await expect(service.createDraft({ ...target, value: 1 })).resolves.toMatchObject({ value: 1 });
  });

  it("keeps private validation logic in a separate helper when the caller replaces the schema method", async () => {
    class LimitCheck {
      readonly #ceiling = 100;
      validate(value: unknown) {
        return typeof value === "number" && value <= this.#ceiling;
      }
    }
    const service = new PolicyReleaseService();
    class LimitSchema {
      readonly version = "1";
      readonly check = new LimitCheck();
      validate(value: unknown) {
        return this.check.validate(value);
      }
    }
    const schema = new LimitSchema();
    service.registerPolicy({ ...policy, schema });
    schema.validate = () => true;
    expect(service.getRegistration("limit")?.schema.validate(101)).toBe(false);
    await expect(service.createDraft({ ...target, value: 101 })).rejects.toBeInstanceOf(
      PolicyValidationFailedProblem,
    );
    await expect(service.createDraft({ ...target, value: 100 })).resolves.toMatchObject({
      value: 100,
    });
  });

  it("keeps both registered validators and the semantic diff", async () => {
    const service = new PolicyReleaseService();
    const input = {
      ...policy,
      schema: { ...policy.schema },
      validate: (value: unknown) => value !== 101,
      semanticDiff: () => [{ field: "limit", before: null, after: 100 }],
    };
    service.registerPolicy(input);
    input.schema.validate = () => true;
    input.validate = () => true;
    input.semanticDiff = () => [];
    for (const value of ["100", 101]) {
      await expect(service.createDraft({ ...target, value })).rejects.toBeInstanceOf(
        PolicyValidationFailedProblem,
      );
    }
    expect((await reviewed(service)).review?.semanticDiff).toEqual([
      { field: "limit", before: null, after: 100 },
    ]);
  });

  it("isolates class policy evaluation from input and returned review metadata", async () => {
    class LimitPolicy {
      readonly id = policy.id;
      readonly schemaVersion = policy.schemaVersion;
      readonly codeRegistrationId = policy.codeRegistrationId;
      readonly schema = { ...policy.schema };
      readonly reviewRequirements = { risk: "financial" as const, independentReviewer: false };
      readonly options = [{ value: "100", label: "One hundred" }];
      readonly fieldDescriptors = policy.fieldDescriptors.map((field) => ({
        ...field,
        options: this.options,
      }));
      evaluate(value: number) {
        return {
          allowed: this.fieldDescriptors.some((field) =>
            field.options.some((option) => option.value === String(value)),
          ),
          requirements: this.reviewRequirements,
        };
      }
    }
    const service = new PolicyReleaseService();
    const input = new LimitPolicy();
    service.registerPolicy(input);
    const draft = await service.createDraft({ ...target, value: 100 });
    const review = await service.review({
      ...target,
      actor: "reviewer",
      expectedRevision: draft.revision,
    });
    await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "initial",
    });
    const evaluate = () =>
      service.evaluate<Record<string, unknown>, ReturnType<LimitPolicy["evaluate"]>>({
        ...target,
        context: {},
      });
    const first = await evaluate();
    assert(first.value);
    Object.assign(first.value.requirements, { risk: "low" });
    input.options.splice(0, 1, { value: "999", label: "Replacement" });
    expect((await evaluate()).value).toEqual({
      allowed: true,
      requirements: { risk: "financial", independentReviewer: false },
    });
    const next = await reviewed(service);
    await expect(
      service.publish({
        ...target,
        expectedRevision: next.revision,
        reviewHash: next.hash,
        idempotencyKey: "self",
      }),
    ).rejects.toBeInstanceOf(PolicyAuthorizationProblem);
  });

  it("keeps the evaluator of an already published revision", async () => {
    const service = new PolicyReleaseService();
    const input = { ...policy };
    const definition = service.registerPolicy(input);
    const review = await reviewed(service);
    const published = await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "publish-limit",
    });
    input.evaluate = () => true;
    expect(service.registerPolicy(input).registrationFingerprint).toBe(
      definition.registrationFingerprint,
    );
    expect(await service.evaluate({ ...target, context: { amount: 150 } })).toMatchObject({
      status: "active",
      version: published.version,
      value: false,
    });
    expect(() => service.registerPolicy({ ...input, codeRegistrationId: "different" })).toThrow(
      PolicyRegistrationConflictProblem,
    );
  });

  it.each(["input", "return", "lookup"])(
    "isolates nested registration metadata from %s",
    async (source) => {
      const service = new PolicyReleaseService();
      const input = {
        ...policy,
        schema: { ...policy.schema },
        fieldDescriptors: policy.fieldDescriptors.map((field) => ({
          ...field,
          options: [{ value: "100", label: "One hundred" }],
        })),
        reviewRequirements: { risk: "low" as const, independentReviewer: false },
      };
      const definition = service.registerPolicy(input);
      const fingerprint = definition.registrationFingerprint;
      const exposed =
        source === "input"
          ? input
          : source === "return"
            ? definition
            : service.getRegistration<number>("limit");
      assert(exposed);
      const field = exposed.fieldDescriptors[0];
      assert(field?.options && exposed.reviewRequirements);
      Object.assign(field.options[0], { value: "999" });
      Object.assign(field, { label: "Changed", write: () => 999 });
      Object.assign(exposed.schema, { validate: () => false });
      Object.assign(exposed.reviewRequirements, { independentReviewer: true });
      expect(service.getRegistration("limit", "1")).toMatchObject({
        registrationFingerprint: fingerprint,
        fieldDescriptors: [{ label: "Limit", options: [{ value: "100" }] }],
        reviewRequirements: { independentReviewer: false },
      });
      const draft = await service.createDraft({ ...target, value: 100 });
      expect(
        await service.updateDraftField({
          ...target,
          expectedRevision: draft.revision,
          descriptorId: "limit",
          value: 200,
        }),
      ).toMatchObject({ value: 200, registrationFingerprint: fingerprint });
    },
  );

  it("registers and evaluates a policy with a typed context and result", async () => {
    const service = new PolicyReleaseService();
    const definition = service.registerPolicy(typedPolicy);
    expect(definition.id).toBe("limit");
    const review = await reviewed(service);
    await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "typed",
    });
    const result = await service.evaluate<TypedContext, TypedDecision>({
      ...target,
      context: { amount: 50 },
    });
    expect(result.value?.allowed).toBe(true);
  });
  it("publishes immutable revisions and replays caller commands after time advances", async () => {
    const { service, store, advance } = setup();
    const review = await reviewed(service);
    expect(review.review?.reviewedHash).toBe(review.hash);
    const command = {
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "publish-1",
    };
    const published = await service.publish(command);
    advance();
    expect(await service.publish(command)).toEqual(published);
    expect((await store.getRevision(scope, "limit", review.revision))?.state).toBe("reviewed");
    expect(await service.evaluate({ ...target, context: { amount: 50 } })).toMatchObject({
      status: "active",
      value: true,
      version: published.version,
    });
    await expect(service.publish({ ...command, reason: "different" })).rejects.toBeInstanceOf(
      PolicyIdempotencyConflictProblem,
    );
    expect(
      await service.resolve({ policyId: "limit", scope: { ...scope, tenantId: "other" } }),
    ).toMatchObject({ status: "unavailable" });
  });
  it("invalidates review on field edits and rejects stale writes and unreviewed publication", async () => {
    const { service } = setup();
    const review = await reviewed(service);
    const edited = await service.updateDraftField({
      ...target,
      expectedRevision: review.revision,
      descriptorId: "limit",
      value: 200,
    });
    expect(edited).toMatchObject({ state: "draft", value: 200 });
    expect(edited.review).toBeUndefined();
    await expect(
      service.updateDraft({ ...target, expectedRevision: review.revision, value: 300 }),
    ).rejects.toBeInstanceOf(PolicyRevisionConflictProblem);
    await expect(
      service.publish({
        ...target,
        expectedRevision: edited.revision,
        reviewHash: review.hash,
        idempotencyKey: "stale",
      }),
    ).rejects.toBeInstanceOf(PolicyInvalidTransitionProblem);
  });
  it("does not append a revision when atomic publication fails", async () => {
    const { service, store } = setup();
    const review = await reviewed(service);
    store.recordPublication = async () => {
      throw new PolicyRevisionConflictProblem("limit", 2, 3);
    };
    await expect(
      service.publish({
        ...target,
        expectedRevision: review.revision,
        reviewHash: review.hash,
        idempotencyKey: "conflict",
      }),
    ).rejects.toBeInstanceOf(PolicyRevisionConflictProblem);
    expect(await store.list(scope, "limit")).toHaveLength(2);
  });
  it("returns a reasoned unavailable state on pause without a declared fallback", async () => {
    const { service } = setup();
    const review = await reviewed(service);
    const published = await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "pub",
    });
    await service.pause({
      ...target,
      expectedRevision: published.revision,
      idempotencyKey: "pause",
      reason: "Incident",
    });
    expect(await service.resolve(target)).toMatchObject({
      status: "unavailable",
      reason: "Incident",
    });
  });
  it("replays the original scheduled publication after reconnecting and creating a later draft", async () => {
    const { service, store, advance } = setup();
    const review = await reviewed(service);
    const effectiveAt = "2026-01-01T00:30:00.000Z";
    const scheduled = await service.schedule({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      effectiveAt,
      idempotencyKey: "schedule",
    });
    advance();
    const command = {
      ...target,
      expectedRevision: scheduled.revision,
      idempotencyKey: "schedule:publish",
    };
    const published = await service.triggerScheduled(command);
    expect(published).toMatchObject({
      state: "published",
      publication: { effectiveAt, reviewHash: review.hash },
    });
    const publication = vi.spyOn(store, "recordPublication");
    const appendAudit = vi.fn();
    const reconnected = new PolicyReleaseService({ store: Object.assign(store, { appendAudit }) });
    reconnected.registerPolicy(policy);
    await expect(reconnected.triggerScheduled(command)).resolves.toEqual(published);
    expect(appendAudit).not.toHaveBeenCalled();
    const denied = new PolicyReleaseService({
      store,
      authorization: { authorize: ({ action }) => action !== "publish" },
    });
    denied.registerPolicy(policy);
    await expect(denied.triggerScheduled(command)).rejects.toBeInstanceOf(
      PolicyAuthorizationProblem,
    );
    await reconnected.createDraft({ ...target, value: 200 });
    const revisions = await store.list(scope, "limit");
    appendAudit.mockClear();
    await expect(reconnected.triggerScheduled(command)).resolves.toEqual(published);
    for (const change of [
      { reason: "changed" },
      { reviewHash: "other" },
      { expectedRevision: review.revision },
    ]) {
      await expect(reconnected.triggerScheduled({ ...command, ...change })).rejects.toBeInstanceOf(
        PolicyIdempotencyConflictProblem,
      );
    }
    expect(await store.list(scope, "limit")).toEqual(revisions);
    expect(publication).not.toHaveBeenCalled();
    expect(appendAudit).not.toHaveBeenCalled();
  });
  it("rejects a first trigger for a reviewed policy without a schedule", async () => {
    const { service } = setup();
    const review = await reviewed(service);
    await expect(
      service.triggerScheduled({
        ...target,
        expectedRevision: review.revision,
        idempotencyKey: "unscheduled",
      }),
    ).rejects.toBeInstanceOf(PolicyInvalidTransitionProblem);
  });
  it("schedules reviewed values, publishes when due and rolls back to an immutable version", async () => {
    const { service, store, advance } = setup();
    const review = await reviewed(service);
    const effectiveAt = "2026-01-01T01:00:00.000Z";
    const scheduled = await service.schedule({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      effectiveAt,
      idempotencyKey: "schedule",
    });
    expect(scheduled.state).toBe("scheduled");
    advance();
    const now = new Date(effectiveAt);
    const [delivery] = await store.listDueSchedules(now);
    assert(delivery);
    expect(await store.claimSchedule(delivery.id, "worker", now, 1000)).toMatchObject({
      state: "claimed",
    });
    const published = await service.publish({
      ...target,
      expectedRevision: scheduled.revision,
      reviewHash: review.hash,
      idempotencyKey: delivery.idempotencyKey,
      effectiveAt,
    });
    expect(await store.completeSchedule(delivery.id, now)).toMatchObject({ state: "completed" });
    expect(
      await store.attachScheduleExecution(delivery.id, "execution", "late-trigger"),
    ).toMatchObject({
      state: "completed",
      executionId: "execution",
      triggerId: "late-trigger",
    });
    const rolledBack = await service.rollback({
      ...target,
      expectedRevision: published.revision,
      toVersion: published.version,
      idempotencyKey: "rollback",
    });
    expect(rolledBack.rollbackOf).toBe(published.version);
    expect(rolledBack.revision).toBe(published.revision + 1);
    expect(await service.resolve({ ...target, version: published.version })).toMatchObject({
      status: "historical",
      value: 100,
    });
  });
  it("evaluates an explicit pause fallback through the registered policy", async () => {
    const service = new PolicyReleaseService();
    service.registerPolicy({ ...policy, fallback: 0 });
    const review = await reviewed(service);
    const published = await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "pub",
    });
    await service.pause({
      ...target,
      expectedRevision: published.revision,
      idempotencyKey: "pause",
    });
    expect(await service.evaluate({ ...target, context: { amount: 50 } })).toMatchObject({
      status: "paused",
      value: false,
    });
  });
  it("rejects values and missing code registrations, and authorizes scope before reads", async () => {
    const { service, store } = setup();
    await expect(service.createDraft({ ...target, value: -1 })).rejects.toBeInstanceOf(
      PolicyValidationFailedProblem,
    );
    await reviewed(service);
    const restarted = new PolicyReleaseService({ store });
    await expect(restarted.resolve(target)).rejects.toBeInstanceOf(
      PolicyRegistrationMissingProblem,
    );
    const denied = new PolicyReleaseService({
      store,
      authorization: { authorize: (request) => request.scope.tenantId !== "tenant-a" },
    });
    denied.registerPolicy(policy);
    await expect(denied.resolve(target)).rejects.toBeInstanceOf(PolicyAuthorizationProblem);
  });
  it("denies field writes before storage and callbacks, and sanitizes callback failures", async () => {
    const store = new InMemoryPolicyReleaseStore();
    const write = vi.fn(() => {
      throw new Error("secret-value");
    });
    const service = new PolicyReleaseService({
      store,
      authorization: { authorize: ({ action }) => action !== "edit" },
    });
    service.registerPolicy({
      ...policy,
      fieldDescriptors: [{ ...policy.fieldDescriptors[0]!, write }],
    });
    const draft = await service.createDraft({ ...target, value: 100 });
    const get = vi.spyOn(store, "get");
    const command = {
      ...target,
      expectedRevision: draft.revision,
      descriptorId: "limit",
      value: 200,
    };
    await expect(service.updateDraftField(command)).rejects.toBeInstanceOf(
      PolicyAuthorizationProblem,
    );
    expect(get).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    const allowed = new PolicyReleaseService({ store });
    allowed.registerPolicy({
      ...policy,
      fieldDescriptors: [{ ...policy.fieldDescriptors[0]!, write }],
    });
    await expect(allowed.updateDraftField(command)).rejects.toThrow("could not be written");
    await expect(allowed.updateDraftField(command)).rejects.not.toThrow("secret-value");
  });

  it("pauses active publication while preserving an editable newer draft and replays receipts", async () => {
    const { service, store, advance } = setup();
    const review = await reviewed(service);
    const published = await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "pub",
    });
    const draft = await service.createDraft({ ...target, value: 200 });
    const command = { ...target, expectedRevision: draft.revision, idempotencyKey: "pause" };
    const [paused, concurrent] = await Promise.all([
      service.pause(command),
      service.pause(command),
    ]);
    expect(concurrent).toEqual(paused);
    advance();
    expect(await service.pause(command)).toEqual(paused);
    expect(await service.resolve(target)).toMatchObject({
      status: "unavailable",
      version: paused.version,
    });
    expect(await service.resolve({ ...target, version: published.version })).toMatchObject({
      status: "historical",
      value: 100,
    });
    const retained = await service.getLatestRevision<number>("limit", scope);
    expect(retained).toMatchObject({ state: "draft", value: 200 });
    expect(retained?.history).toEqual(draft.history);
    await expect(
      service.updateDraft({ ...target, expectedRevision: retained!.revision, value: 300 }),
    ).resolves.toMatchObject({ value: 300 });
    expect(await store.findCommandReceipt(scope, "limit", "pause")).toMatchObject({
      status: "paused",
      revision: paused.revision,
    });
    await expect(service.pause({ ...command, reason: "different" })).rejects.toBeInstanceOf(
      PolicyIdempotencyConflictProblem,
    );
    await expect(service.pause({ ...command, fallback: 123 } as typeof command)).rejects.toThrow(
      "declared in code",
    );
  });

  it("resolves historical schemas and evaluates the revision selected by the first resolution", async () => {
    const { service, store } = setup();
    const review = await reviewed(service);
    const published = await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "v1",
    });
    service.registerPolicy({
      ...policy,
      schemaVersion: "2",
      codeRegistrationId: "limit:v2",
      schema: { ...policy.schema, version: "2" },
      evaluate: () => "wrong evaluator",
    });
    const draft = await service.createDraft({ ...target, value: 200 });
    expect(draft.schemaVersion).toBe("2");
    const nextReview = await service.review({ ...target, expectedRevision: draft.revision });
    const next = await service.publish({
      ...target,
      expectedRevision: nextReview.revision,
      reviewHash: nextReview.hash,
      idempotencyKey: "v2",
    });
    expect(await service.resolve({ ...target, version: published.version })).toMatchObject({
      status: "historical",
      value: 100,
    });
    expect(await service.evaluate({ ...target, context: { amount: 50 } })).toMatchObject({
      value: "wrong evaluator",
      version: next.version,
    });
    const resolve = vi
      .spyOn(store, "resolve")
      .mockResolvedValueOnce({
        ...target,
        status: "active",
        version: published.version,
        hash: published.hash,
      })
      .mockResolvedValue({ ...target, status: "active", version: next.version, hash: next.hash });
    expect(await service.evaluate({ ...target, context: { amount: 50 } })).toMatchObject({
      value: true,
      version: published.version,
    });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it.each([
    { risk: "financial" as const, independentReviewer: false },
    new (class {
      get risk() {
        return "financial" as const;
      }
      readonly independentReviewer = false;
    })(),
  ])("requires an independent reviewer for financial policies (%#)", async (reviewRequirements) => {
    const service = new PolicyReleaseService();
    service.registerPolicy({
      ...policy,
      reviewRequirements,
    });
    const review = await reviewed(service);
    await expect(
      service.publish({
        ...target,
        expectedRevision: review.revision,
        reviewHash: review.hash,
        idempotencyKey: "self",
      }),
    ).rejects.toBeInstanceOf(PolicyAuthorizationProblem);
    const edit = await service.updateDraft({
      ...target,
      expectedRevision: review.revision,
      value: 200,
    });
    const independent = await service.review({
      ...target,
      actor: "reviewer",
      expectedRevision: edit.revision,
    });
    await expect(
      service.publish({
        ...target,
        expectedRevision: independent.revision,
        reviewHash: independent.hash,
        idempotencyKey: "approved",
      }),
    ).resolves.toMatchObject({ state: "published" });
  });
  it.each([
    ["tenantId", { app: "checkout", environment: "production" }],
    ["app", { ...scope, app: " " }],
    ["environment", { ...scope, environment: " " }],
    ["tenantId", { ...scope, tenantId: " " }],
  ])("rejects invalid %s scope with a structured diagnostic", async (field, invalidScope) => {
    const { service } = setup();
    await expect(
      service.resolve({ policyId: "limit", scope: invalidScope as typeof scope }),
    ).rejects.toMatchObject({
      code: "features/policy/invalid-definition",
      message: expect.stringContaining(`scope.${field}`),
    });
  });
  it.each(["publish", "schedule", "rollback"] as const)(
    "returns the persisted %s revision for concurrent retries with advancing clock",
    async (action) => {
      let tick = Date.parse("2026-01-01T00:00:00.000Z");
      const store = new InMemoryPolicyReleaseStore();
      const service = new PolicyReleaseService({ store, clock: { now: () => new Date(tick++) } });
      service.registerPolicy(policy);
      const review = await reviewed(service);
      const initial =
        action === "rollback"
          ? await service.publish({
              ...target,
              expectedRevision: review.revision,
              reviewHash: review.hash,
              idempotencyKey: "initial",
            })
          : review;
      let arrivals = 0;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const record = store.recordPublication.bind(store);
      vi.spyOn(store, "recordPublication").mockImplementation(async (input) => {
        arrivals += 1;
        if (arrivals === 2) release();
        await barrier;
        return record(input);
      });
      const command = {
        ...target,
        expectedRevision: initial.revision,
        reviewHash: initial.hash,
        idempotencyKey: "concurrent",
      };
      const invoke = () =>
        action === "schedule"
          ? service.schedule({ ...command, effectiveAt: "2026-01-02T00:00:00.000Z" })
          : action === "rollback"
            ? service.rollback({ ...command, toVersion: initial.version })
            : service.publish(command);
      const [first, second] = await Promise.all([invoke(), invoke()]);
      expect(second).toEqual(first);
      expect(first).toEqual(await store.getRevision(scope, "limit", first.revision));
    },
  );

  it("resolves historical pauses and rejects future rollback activation", async () => {
    let time = new Date("2026-01-01T00:00:00.000Z");
    const service = new PolicyReleaseService({ clock: { now: () => time } });
    service.registerPolicy(policy);
    const review = await reviewed(service);
    const published = await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "initial",
    });
    time = new Date("2026-01-01T01:00:00.000Z");
    const paused = await service.pause({
      ...target,
      expectedRevision: published.revision,
      idempotencyKey: "pause",
    });
    time = new Date("2026-01-01T02:00:00.000Z");
    await expect(
      service.rollback({
        ...target,
        expectedRevision: paused.revision,
        toVersion: published.version,
        idempotencyKey: "future",
        effectiveAt: "2026-01-01T03:00:00.000Z",
      }),
    ).rejects.toThrow("immediately");
    expect(await service.getLatestRevision("limit", scope)).toEqual(paused);
    expect(await service.resolve(target)).toMatchObject({
      status: "unavailable",
      version: paused.version,
    });
    expect(await service.resolve({ ...target, at: "2026-01-01T00:30:00.000Z" })).toMatchObject({
      status: "active",
      version: published.version,
    });
    expect(await service.resolve({ ...target, at: "2026-01-01T01:30:00.000Z" })).toMatchObject({
      status: "unavailable",
      version: paused.version,
    });
    time = new Date("2026-01-01T03:00:00.000Z");
    const rollback = await service.rollback({
      ...target,
      expectedRevision: paused.revision,
      toVersion: published.version,
      idempotencyKey: "immediate",
      effectiveAt: "2026-01-01T00:00:00.000Z",
    });
    expect(await service.resolve(target)).toMatchObject({
      status: "active",
      version: rollback.version,
    });
    expect(await service.resolve({ ...target, at: "2026-01-01T00:30:00.000Z" })).toMatchObject({
      status: "active",
      version: published.version,
    });
    expect(await service.resolve({ ...target, at: "2026-01-01T01:30:00.000Z" })).toMatchObject({
      status: "unavailable",
      version: paused.version,
    });
  });

  it("retains a schema-valid null edit and publishes its reviewed value", async () => {
    const service = new PolicyReleaseService();
    service.registerPolicy<number | null>({
      ...policy,
      semanticDiff: undefined,
      fieldDescriptors: [],
      schema: { version: "1", validate: (value) => value === null || typeof value === "number" },
      evaluate: (value) => value,
    });
    const draft = await service.createDraft({ ...target, value: 100 });
    const edited = await service.updateDraft({
      ...target,
      expectedRevision: draft.revision,
      value: null,
    });
    expect(edited.value).toBeNull();
    const review = await service.review({ ...target, expectedRevision: edited.revision });
    const published = await service.publish({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "nullable",
    });
    expect(published.value).toBeNull();
    expect(await service.evaluate({ ...target, context: {} })).toMatchObject({
      value: null,
      version: published.version,
    });
  });
  it("persists schedule delivery metadata atomically and cancels pending delivery", async () => {
    const { service, store, advance } = setup();
    const review = await reviewed(service);
    const scheduled = await service.schedule({
      ...target,
      expectedRevision: review.revision,
      reviewHash: review.hash,
      idempotencyKey: "schedule-delivery",
      effectiveAt: "2026-01-01T01:00:00.000Z",
    });
    advance();
    const due = await store.listDueSchedules(new Date("2026-01-01T01:00:00.000Z"));
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      revision: scheduled.revision,
      reviewHash: review.hash,
      metadata: {
        command: {
          ...target,
          expectedRevision: scheduled.revision,
          reviewHash: review.hash,
          idempotencyKey: "schedule-delivery:publish",
        },
      },
    });
    await service.cancelSchedule({ ...target, expectedRevision: scheduled.revision });
    expect(await store.listDueSchedules(new Date("2026-01-01T01:00:00.000Z"))).toEqual([]);
    expect(await store.getSchedule(due[0]!.id)).toMatchObject({ state: "cancelled" });
  });
  it.each(["createDraft", "pause", "rollback"] as const)(
    "cancels scheduled delivery when %s supersedes its revision",
    async (action) => {
      const { service, store, advance } = setup();
      const initial = await reviewed(service);
      const published = await service.publish({
        ...target,
        expectedRevision: initial.revision,
        reviewHash: initial.hash,
        idempotencyKey: "publish",
      });
      const next = await reviewed(service);
      const effectiveAt = "2026-01-01T01:00:00.000Z";
      const scheduled = await service.schedule({
        ...target,
        expectedRevision: next.revision,
        reviewHash: next.hash,
        idempotencyKey: "schedule",
        effectiveAt,
      });
      const dueAt = new Date(effectiveAt);
      const [delivery] = await store.listDueSchedules(dueAt);
      assert(delivery);
      expect(delivery).toMatchObject({ revision: scheduled.revision, state: "pending" });
      const otherDelivery = await store.schedule({
        policyId: target.policyId,
        scope: { ...scope, tenantId: "tenant-b" },
        revision: scheduled.revision,
        reviewHash: next.hash,
        idempotencyKey: delivery.idempotencyKey,
        effectiveAt,
      });
      const command = { ...target, expectedRevision: scheduled.revision, idempotencyKey: action };
      if (action === "createDraft") {
        await expect(service.createDraft({ ...target, value: 50 })).resolves.toMatchObject({
          state: "draft",
        });
      } else if (action === "pause") {
        advance();
        expect(await store.claimSchedule(delivery.id, "worker", dueAt, 1000)).toMatchObject({
          state: "claimed",
        });
        await expect(service.pause(command)).resolves.toMatchObject({ state: "paused" });
      } else {
        await expect(
          service.rollback({ ...command, toVersion: published.version }),
        ).resolves.toMatchObject({
          rollbackOf: published.version,
        });
      }
      expect(await store.getSchedule(delivery.id)).toMatchObject({ state: "cancelled" });
      if (action === "pause") {
        expect(await store.failSchedule(delivery.id, dueAt, "Late publisher")).toMatchObject({
          state: "cancelled",
          claimedBy: undefined,
          leaseUntil: undefined,
        });
      }
      expect((await store.listDueSchedules(dueAt)).map((entry) => entry.id)).toEqual([
        otherDelivery.id,
      ]);
      expect(await store.claimSchedule(delivery.id, "another-worker", dueAt, 1000)).toBeNull();
    },
  );
  it.each(["publish", "schedule"] as const)(
    "rejects a missing or empty %s review hash before writes",
    async (action) => {
      const { service, store } = setup();
      const review = await reviewed(service);
      const write = vi.spyOn(store, "recordPublication");
      const command = {
        ...target,
        expectedRevision: review.revision,
        idempotencyKey: "missing-hash",
        effectiveAt: action === "publish" ? "2026-01-01T00:00:00.000Z" : "2026-01-01T01:00:00.000Z",
      };
      // @ts-expect-error Exercise an untyped caller omitting the required review hash.
      await expect(service[action](command)).rejects.toBeInstanceOf(PolicyStaleReviewProblem);
      await expect(service[action]({ ...command, reviewHash: "" })).rejects.toBeInstanceOf(
        PolicyStaleReviewProblem,
      );
      expect(write).not.toHaveBeenCalled();
      expect(await store.get(scope, "limit")).toEqual(review);
      expect(await store.findCommandReceipt(scope, "limit", command.idempotencyKey)).toBeNull();
      expect(await store.listDueSchedules(new Date("2026-01-02T00:00:00.000Z"))).toEqual([]);
    },
  );
});
