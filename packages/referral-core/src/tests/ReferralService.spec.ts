import { createHash } from "node:crypto";
import { CreditLedgerService, InMemoryCreditLedgerStore } from "@croco/credits-core";
import { describe, expect, it, vi } from "vitest";
import { FirstPartyReferralCreditGrantAdapter } from "../credit-grant";
import { InMemoryReferralStore } from "../libs/InMemoryReferralStore";
import { registerReferralProgram } from "../libs/ReferralProgram";
import { ReferralService } from "../libs/ReferralService";
import {
  InvalidReferralProgramProblem,
  ReferralAttributionStateConflictProblem,
  ReferralBenefitFailedProblem,
  ReferralDuplicateClaimProblem,
  ReferralExistingCustomerProblem,
  ReferralLinkExpiredProblem,
  ReferralLinkRevokedProblem,
  ReferralProgramConflictProblem,
  ReferralQualificationRejectedProblem,
  ReferralRecoveryPagingUnsupportedProblem,
  ReferralSelfReferralProblem,
  ReferralSubjectLimitReachedProblem,
  ReferralTenantMismatchProblem,
} from "../libs/problems";
import { generateReferralToken, hashReferralToken } from "../libs/linkToken";
import type { ReferralTx } from "../libs/ReferralStore";
import type {
  ReferralBenefitSide,
  ReferralFulfillmentPort,
  ReferralFulfillmentResult,
  ReferralNoveltyHook,
  ReferralNoveltyVerdict,
  ReferralQualificationVerdict,
  ReferralSubject,
  RegisterReferralProgramInput,
} from "../libs/types";

const SCOPE = { appId: "shop", environment: "production", tenantId: "tenant-a" };

function referrer(): ReferralSubject {
  return { ...SCOPE, kind: "customer", id: "referrer-1" };
}

function recipient(id = "recipient-1"): ReferralSubject {
  return { ...SCOPE, kind: "customer", id };
}

function programInput(): RegisterReferralProgramInput {
  const now = new Date("2026-01-01T00:00:00Z");
  return {
    id: "referral-welcome",
    version: 1,
    benefitCycleId: "cycle-1",
    conversionWindowMs: 30 * 24 * 60 * 60 * 1000,
    qualifyingAction: "first-purchase",
    referrerBenefit: { kind: "trial-credits", creditAmount: "10" },
    recipientBenefit: { kind: "trial-credits", creditAmount: "5" },
    startsAt: now,
    endsAt: new Date("2026-12-31T00:00:00Z"),
    perSubjectLimit: 1,
    budgetTotal: "1000",
    budgetPerAttribution: "20",
    actorId: "operator-1",
    reason: "launch referral program",
    idempotencyKey: "program:referral-welcome:1",
  };
}

function fulfillmentOk(): ReferralFulfillmentPort {
  return {
    fulfill: async ({ idempotencyKey }) => ({
      outcome: "granted",
      grantRef: `grant:${idempotencyKey}`,
    }),
    check: async () => null,
    reverse: async ({ returnIdempotencyKey }) => ({ returnRef: `return:${returnIdempotencyKey}` }),
  };
}

// Keep production in-memory rollback outside this fix, but run the service suite
// with atomic test transactions so a callback throw cannot preserve writes.
class RollbackReferralStore extends InMemoryReferralStore {
  override async transact<T>(work: (tx: ReferralTx) => Promise<T>): Promise<T> {
    return super.transact(async (tx) => {
      const snapshot = Object.fromEntries(
        Object.entries(this)
          .filter(([, value]) => value instanceof Map || Array.isArray(value))
          .map(([key, value]) => [key, structuredClone(value)]),
      );
      try {
        return await work(tx);
      } catch (error) {
        Object.assign(this, snapshot);
        throw error;
      }
    });
  }
}

function serviceWith(overrides: Partial<ConstructorParameters<typeof ReferralService>[0]> = {}): {
  readonly service: ReferralService;
  readonly store: InMemoryReferralStore;
} {
  const store = new RollbackReferralStore();
  const service = new ReferralService({
    store,
    tokens: { generateToken: generateReferralToken, hashToken: hashReferralToken },
    novelty: () => ({ novelty: "new", reason: "authoritative signup source confirms new" }),
    qualification: () => ({
      qualified: true,
      sourceEventId: "event-1",
      qualifyingAction: "first-purchase",
      eligibleReason: "first purchase observed",
    }),
    fulfillment: fulfillmentOk(),
    clock: () => new Date("2026-02-01T00:00:00Z"),
    idGenerator: (() => {
      let next = 0;
      return () => `id-${(next += 1)}`;
    })(),
    ...overrides,
  });
  return { service, store };
}

describe("ReferralService", () => {
  it("replays an identical program registration at a later time", async () => {
    const originalTime = new Date("2026-02-01T00:00:00Z");
    const clock = vi.fn(() => originalTime);
    const { service } = serviceWith({ clock });
    const first = await service.registerProgram(programInput());
    expect(first.created).toBe(true);
    expect(first.program.familyId).toBe("referral-welcome");

    clock.mockReturnValue(new Date("2026-02-02T00:00:00Z"));
    const replay = await service.registerProgram(programInput());
    expect(replay).toEqual({ program: first.program, created: false });
    expect(replay.program.registeredAt).toEqual(originalTime);

    await expect(
      service.registerProgram({ ...programInput(), reason: "changed launch reason" }),
    ).rejects.toBeInstanceOf(ReferralProgramConflictProblem);
  });

  it.each([
    ["10", "10", "10"],
    ["7", "4", "10"],
    ["0.1", "0.2", "0.299999999999999999"],
    ["0.999999999999999999", "0.000000000000000002", "1"],
  ])(
    "rejects combined credits %s + %s above cap %s before persistence",
    async (left, right, cap) => {
      const { service, store } = serviceWith();
      await expect(
        service.registerProgram({
          ...programInput(),
          referrerBenefit: { kind: "trial-credits", creditAmount: left },
          recipientBenefit: { kind: "trial-credits", creditAmount: right },
          budgetPerAttribution: cap,
        }),
      ).rejects.toBeInstanceOf(InvalidReferralProgramProblem);
      expect(await store.getProgram("referral-welcome", 1)).toBeNull();
      expect(await store.listAudits()).toEqual([]);
    },
  );

  it.each([
    ["10", "10", "20"],
    ["0.1", "0.2", "0.3"],
    ["0.999999999999999999", "0.000000000000000001", "1"],
    ["7", "4", "12"],
    ["10", null, "10"],
    [null, "5", "5"],
    [null, null, "1"],
  ])("fulfills credits %s + %s within reserved cap %s", async (left, right, cap) => {
    const grants: { side: string; amount: string }[] = [];
    const { service, store } = serviceWith({
      fulfillment: {
        ...fulfillmentOk(),
        fulfill: async ({ intent, idempotencyKey }) => {
          if (intent.benefit.kind === "trial-credits") {
            grants.push({ side: intent.side, amount: intent.benefit.creditAmount });
          }
          return { outcome: "granted", grantRef: `grant:${idempotencyKey}` };
        },
      },
    });
    await service.registerProgram({
      ...programInput(),
      referrerBenefit:
        left === null ? { kind: "none" } : { kind: "trial-credits", creditAmount: left },
      recipientBenefit:
        right === null ? { kind: "none" } : { kind: "trial-credits", creditAmount: right },
      budgetPerAttribution: cap,
    });
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const { attribution } = await service.claimAttribution({ token, recipient: recipient() });
    expect(await store.readBudgetReserved("referral-welcome", 1)).toBe(cap);
    await service.qualifyAttribution({ attributionId: attribution.id, recipient: recipient() });
    expect((await service.fulfillBenefits({ attributionId: attribution.id })).state).toBe(
      "fulfilled",
    );
    expect(grants).toEqual([
      ...(left === null ? [] : [{ side: "referrer", amount: left }]),
      ...(right === null ? [] : [{ side: "recipient", amount: right }]),
    ]);
    await service.fulfillBenefits({ attributionId: attribution.id });
    expect(grants).toHaveLength(Number(left !== null) + Number(right !== null));
  });

  it("creates a link whose stored row carries only the token hash", async () => {
    const { service, store } = serviceWith();
    await service.registerProgram(programInput());
    const { link, token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    expect(token.length).toBeGreaterThan(16);
    expect(link.tokenHash).toBe(hashReferralToken(token));
    const stored = await store.getLinkByTokenHash(link.tokenHash);
    expect(stored?.id).toBe(link.id);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it("claims first-valid attribution and holds a later duplicate without stealing", async () => {
    const { service, store } = serviceWith();
    await service.registerProgram(programInput());
    const first = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const second = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: { ...SCOPE, kind: "customer", id: "referrer-2" },
    });
    const won = await service.claimAttribution({ token: first.token, recipient: recipient() });
    expect(won.firstValid).toBe(true);
    expect(won.attribution.state).toBe("claimed");
    await expect(
      service.claimAttribution({
        token: second.token,
        recipient: recipient(),
        attributionId: "duplicate",
      }),
    ).rejects.toBeInstanceOf(ReferralDuplicateClaimProblem);
    const kept = await service.getAttribution(won.attribution.id);
    expect(kept?.referrer.id).toBe("referrer-1");
    expect(await store.getAttribution("duplicate")).toMatchObject({
      state: "held",
      holdReason: "duplicate-claim",
    });
    await expect(
      service.qualifyAttribution({ attributionId: "duplicate", recipient: recipient() }),
    ).rejects.toBeInstanceOf(ReferralDuplicateClaimProblem);
    const replay = await service.claimAttribution({
      token: second.token,
      recipient: recipient(),
      attributionId: "duplicate",
    });
    expect(replay).toMatchObject({
      created: false,
      firstValid: false,
      attribution: { id: "duplicate" },
    });
    expect(
      (await store.listAudits()).filter((entry) => entry.action === "attribution.held-duplicate"),
    ).toHaveLength(1);
    expect(await store.readBudgetReserved("referral-welcome", 1)).toBe("20");
  });

  it("rejects self-referral, other-tenant links, revoked links, and expired links distinctly", async () => {
    const { service } = serviceWith();
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    await expect(service.claimAttribution({ token, recipient: referrer() })).rejects.toBeInstanceOf(
      ReferralSelfReferralProblem,
    );
    await expect(
      service.claimAttribution({
        token,
        recipient: {
          appId: "shop",
          environment: "production",
          tenantId: "tenant-b",
          kind: "customer",
          id: "x",
        },
      }),
    ).rejects.toBeInstanceOf(ReferralTenantMismatchProblem);
    const revoked = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const stored = await service.listAttributions({});
    void stored;
    await service.revokeLink({ linkId: revoked.link.id, actorId: "operator-1", reason: "abuse" });
    await expect(
      service.claimAttribution({ token: revoked.token, recipient: recipient("r-2") }),
    ).rejects.toBeInstanceOf(ReferralLinkRevokedProblem);
    const short = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
      linkTtlMs: 60_000,
    });
    await expect(
      service.claimAttribution({
        token: short.token,
        recipient: recipient("r-3"),
        now: new Date("2026-06-01T00:00:00Z"),
      }),
    ).rejects.toBeInstanceOf(ReferralLinkExpiredProblem);
  });

  it("rejects existing customers and holds unknown novelty without silent success", async () => {
    const existing = serviceWith({
      novelty: () => ({ novelty: "existing", reason: "email already owns an order" }),
    });
    await existing.service.registerProgram(programInput());
    const link = await existing.service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    await expect(
      existing.service.claimAttribution({ token: link.token, recipient: recipient() }),
    ).rejects.toBeInstanceOf(ReferralExistingCustomerProblem);

    const unknown = serviceWith({
      novelty: () => ({ novelty: "unknown", reason: "signup source timed out" }),
    });
    await unknown.service.registerProgram(programInput());
    const pending = await unknown.service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const held = await unknown.service.claimAttribution({
      token: pending.token,
      recipient: recipient(),
    });
    expect(held.attribution.state).toBe("held");
    expect(held.attribution.holdReason).toBe("unknown-novelty");
    expect(() => registerReferralProgram({ ...programInput(), id: "  " })).toThrow();
  });

  describe("unknown novelty qualification", () => {
    async function heldReferral() {
      const store = new InMemoryReferralStore();
      let verdict: ReferralNoveltyVerdict = { novelty: "unknown", reason: "source unavailable" };
      const novelty = vi.fn<ReferralNoveltyHook>(() => verdict);
      const qualification = vi.fn(() => ({
        qualified: true as const,
        sourceEventId: "purchase-1",
        qualifyingAction: "first-purchase",
        eligibleReason: "purchase confirmed",
      }));
      const fulfillment = { ...fulfillmentOk(), fulfill: vi.fn(fulfillmentOk().fulfill) };
      const { service } = serviceWith({ store, novelty, qualification, fulfillment });
      await service.registerProgram(programInput());
      const { token } = await service.createReferralLink({
        programId: "referral-welcome",
        referrer: referrer(),
      });
      const { attribution } = await service.claimAttribution({ token, recipient: recipient() });
      return {
        service,
        store,
        token,
        attribution,
        novelty,
        qualification,
        fulfillment,
        input: { attributionId: attribution.id, recipient: recipient() },
        setNovelty: (next: ReferralNoveltyVerdict) => {
          verdict = next;
        },
      };
    }

    it("keeps unknown novelty held without invoking action qualification or creating benefits", async () => {
      const fixture = await heldReferral();
      const { service, store, input, attribution, novelty, qualification, fulfillment } = fixture;
      expect(await service.qualifyAttribution(input)).toEqual(attribution);
      expect(await service.qualifyAttribution(input)).toEqual(attribution);
      expect(novelty).toHaveBeenCalledTimes(3);
      expect(qualification).not.toHaveBeenCalled();
      expect(await store.listBenefitIntents({ attributionId: attribution.id })).toEqual([]);
      expect(await store.readBudgetReserved("referral-welcome", 1)).toBe("20");
      await expect(service.fulfillBenefits(input)).rejects.toBeInstanceOf(
        ReferralAttributionStateConflictProblem,
      );
      expect(fulfillment.fulfill).not.toHaveBeenCalled();
    });

    it("commits existing-customer rejection and releases only its own reservation under competing retries", async () => {
      const fixture = await heldReferral();
      const { service, store, input, token, attribution, qualification, fulfillment } = fixture;
      await service.claimAttribution({ token, recipient: recipient("other") });
      fixture.setNovelty({ novelty: "existing", reason: "prior order confirmed" });
      const results = await Promise.allSettled([
        service.qualifyAttribution(input),
        service.qualifyAttribution(input),
      ]);
      expect(results[0]).toMatchObject({
        status: "rejected",
        reason: expect.any(ReferralExistingCustomerProblem),
      });
      expect(results[1]).toMatchObject({
        status: "rejected",
        reason: expect.any(ReferralAttributionStateConflictProblem),
      });
      expect(await store.getAttribution(attribution.id)).toMatchObject({
        state: "rejected",
        rejectReason: "existing-customer",
        holdReason: undefined,
        qualification: undefined,
      });
      expect(await store.readBudgetReserved("referral-welcome", 1)).toBe("20");
      expect(
        (await store.listAudits()).filter((entry) => entry.action === "attribution.rejected"),
      ).toMatchObject([{ targetId: attribution.id, reason: "prior order confirmed" }]);
      expect(qualification).not.toHaveBeenCalled();
      expect(await store.listBenefitIntents({ attributionId: attribution.id })).toEqual([]);
      expect(fulfillment.fulfill).not.toHaveBeenCalled();
    });

    it("qualifies a newly confirmed recipient once with the pinned identity and budget", async () => {
      const fixture = await heldReferral();
      const { service, store, input, attribution, novelty, qualification } = fixture;
      await service.registerProgram({
        ...programInput(),
        version: 2,
        qualifyingAction: "second-purchase",
        idempotencyKey: "program:referral-welcome:2",
      });
      fixture.setNovelty({ novelty: "new", reason: "signup confirmed" });
      const results = await Promise.all([
        service.qualifyAttribution(input),
        service.qualifyAttribution(input),
      ]);
      expect(results[0]).toEqual(results[1]);
      expect(results[0]).toMatchObject({ state: "benefits-pending", holdReason: undefined });
      expect(novelty).toHaveBeenLastCalledWith({
        recipient: recipient(),
        attribution: { id: attribution.id, programId: "referral-welcome", programVersion: 1 },
        now: new Date("2026-02-01T00:00:00Z"),
      });
      expect(novelty).toHaveBeenCalledTimes(2);
      expect(qualification).toHaveBeenCalledTimes(1);
      expect(await store.readBudgetReserved("referral-welcome", 1)).toBe("20");
      expect(await store.listBenefitIntents({ attributionId: attribution.id })).toHaveLength(2);
      const fulfilled = await service.fulfillBenefits(input);
      expect(fulfilled.state).toBe("fulfilled");
      expect(await service.fulfillBenefits(input)).toEqual(fulfilled);
      expect(fixture.fulfillment.fulfill).toHaveBeenCalledTimes(2);
    });

    it("preserves a hold on novelty provider failure so a corrected retry can qualify", async () => {
      const fixture = await heldReferral();
      const failure = new Error("novelty source failed");
      fixture.novelty.mockRejectedValueOnce(failure);
      await expect(fixture.service.qualifyAttribution(fixture.input)).rejects.toBe(failure);
      expect(await fixture.store.getAttribution(fixture.attribution.id)).toEqual(
        fixture.attribution,
      );
      expect(fixture.qualification).not.toHaveBeenCalled();
      expect(await fixture.store.readBudgetReserved("referral-welcome", 1)).toBe("20");
      fixture.setNovelty({ novelty: "new", reason: "source recovered" });
      expect(await fixture.service.qualifyAttribution(fixture.input)).toMatchObject({
        state: "benefits-pending",
      });
    });

    it("retains confirmed claim behavior without rechecking novelty", async () => {
      const fixture = await heldReferral();
      fixture.setNovelty({ novelty: "new", reason: "confirmed at claim" });
      const { attribution } = await fixture.service.claimAttribution({
        token: fixture.token,
        recipient: recipient("confirmed"),
      });
      fixture.novelty.mockRejectedValue(new Error("later source outage"));
      expect(
        await fixture.service.qualifyAttribution({
          attributionId: attribution.id,
          recipient: recipient("confirmed"),
        }),
      ).toMatchObject({ state: "benefits-pending" });
      expect(fixture.novelty).toHaveBeenCalledTimes(2);
    });

    it("expires an unresolved hold without querying novelty or releasing another claim's budget", async () => {
      const fixture = await heldReferral();
      await fixture.service.claimAttribution({
        token: fixture.token,
        recipient: recipient("other"),
      });
      const expired = await fixture.service.qualifyAttribution({
        ...fixture.input,
        now: fixture.attribution.expiresAt,
      });
      expect(expired.state).toBe("expired");
      expect(fixture.novelty).toHaveBeenCalledTimes(2);
      expect(fixture.qualification).not.toHaveBeenCalled();
      expect(await fixture.store.readBudgetReserved("referral-welcome", 1)).toBe("20");
    });
  });

  it("qualifies once and fulfills both sides with one benefit per side", async () => {
    const { service } = serviceWith();
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const claimed = await service.claimAttribution({ token, recipient: recipient() });
    const qualified = await service.qualifyAttribution({
      attributionId: claimed.attribution.id,
      recipient: recipient(),
    });
    expect(["benefits-pending", "qualified"]).toContain(qualified.state);
    const fulfilled = await service.fulfillBenefits({ attributionId: claimed.attribution.id });
    expect(fulfilled.state).toBe("fulfilled");
    const intents = await service.listBenefitIntents({ attributionId: claimed.attribution.id });
    expect(intents).toHaveLength(2);
    expect(new Set(intents.map((intent) => intent.side)).size).toBe(2);
    expect(new Set(intents.map((intent) => intent.idempotencyKey)).size).toBe(2);
    const again = await service.fulfillBenefits({ attributionId: claimed.attribution.id });
    expect(again.state).toBe("fulfilled");
  });

  it.each([
    { qualifyingAction: "unrelated-page-view" },
    { qualifyingAction: " first-purchase " },
    { sourceEventId: "" },
    { sourceEventId: " \t\n" },
    { sourceEventId: 42 },
    { eligibleReason: "" },
    { eligibleReason: " \t\n" },
    { eligibleReason: null },
  ])("preserves the claim when positive qualification evidence is invalid: %j", async (invalid) => {
    const store = new InMemoryReferralStore();
    const { service } = serviceWith({
      store,
      qualification: () =>
        ({
          qualified: true,
          sourceEventId: "purchase-42",
          qualifyingAction: "first-purchase",
          eligibleReason: "first purchase confirmed",
          ...invalid,
        }) as ReferralQualificationVerdict,
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const { attribution } = await service.claimAttribution({ token, recipient: recipient() });
    const audits = await store.listAudits();

    await expect(
      service.qualifyAttribution({ attributionId: attribution.id, recipient: recipient() }),
    ).rejects.toMatchObject({
      code: "referral-core/qualification-evidence-invalid",
      status: 500,
      extensions: { retryable: false },
    });
    expect(await store.getAttribution(attribution.id)).toEqual(attribution);
    expect(await store.readBudgetReserved("referral-welcome", 1)).toBe("20");
    expect(await service.listBenefitIntents({ attributionId: attribution.id })).toEqual([]);
    expect(await store.listAudits()).toEqual(audits);
    await expect(service.fulfillBenefits({ attributionId: attribution.id })).rejects.toBeInstanceOf(
      ReferralAttributionStateConflictProblem,
    );
  });

  it("validates against the pinned program and replays corrected evidence without duplicate intents", async () => {
    let action = "second-purchase";
    const { service, store } = serviceWith({
      qualification: () => ({
        qualified: true,
        sourceEventId: "purchase-42",
        qualifyingAction: action,
        eligibleReason: "purchase confirmed",
      }),
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      programVersion: 1,
      referrer: referrer(),
    });
    const { attribution } = await service.claimAttribution({ token, recipient: recipient() });
    await service.registerProgram({
      ...programInput(),
      version: 2,
      qualifyingAction: "second-purchase",
      idempotencyKey: "program:referral-welcome:2",
    });
    const input = { attributionId: attribution.id, recipient: recipient() };
    await expect(service.qualifyAttribution(input)).rejects.toMatchObject({
      code: "referral-core/qualification-evidence-invalid",
    });
    action = "first-purchase";
    const qualified = await service.qualifyAttribution(input);
    expect(qualified.state).toBe("benefits-pending");
    expect(qualified.qualification).toMatchObject({
      sourceEventId: "purchase-42",
      qualifyingAction: "first-purchase",
      eligibleReason: "purchase confirmed",
    });
    const audits = await store.listAudits();
    const intents = await service.listBenefitIntents({ attributionId: attribution.id });
    expect(intents).toHaveLength(2);
    expect(await service.qualifyAttribution(input)).toEqual(qualified);
    expect(await service.listBenefitIntents({ attributionId: attribution.id })).toEqual(intents);
    expect(await store.listAudits()).toEqual(audits);
    expect(await store.readBudgetReserved("referral-welcome", 1)).toBe("20");
  });

  it("preserves provider failures without rejecting the recipient or releasing its reservation", async () => {
    const failure = new ReferralBenefitFailedProblem("source", "recipient", "source unavailable");
    const store = new InMemoryReferralStore();
    const { service } = serviceWith({
      store,
      qualification: async () => {
        throw failure;
      },
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const { attribution } = await service.claimAttribution({ token, recipient: recipient() });
    const audits = await store.listAudits();
    await expect(
      service.qualifyAttribution({ attributionId: attribution.id, recipient: recipient() }),
    ).rejects.toBe(failure);
    expect(await store.getAttribution(attribution.id)).toEqual(attribution);
    expect(await store.readBudgetReserved("referral-welcome", 1)).toBe("20");
    expect(await service.listBenefitIntents({ attributionId: attribution.id })).toEqual([]);
    expect(await store.listAudits()).toEqual(audits);
  });

  it("keeps partial success per side without re-paying the completed side", async () => {
    const grants: string[] = [];
    const flaky: ReferralFulfillmentPort = {
      fulfill: async ({ idempotencyKey, intent }) => {
        if (intent.side === "recipient") return { outcome: "failed", reason: "ledger declined" };
        grants.push(idempotencyKey);
        return { outcome: "granted", grantRef: `grant:${idempotencyKey}` };
      },
      check: async () => null,
    };
    const { service } = serviceWith({ fulfillment: flaky });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const claimed = await service.claimAttribution({ token, recipient: recipient() });
    await service.qualifyAttribution({
      attributionId: claimed.attribution.id,
      recipient: recipient(),
    });
    const partial = await service.fulfillBenefits({ attributionId: claimed.attribution.id });
    expect(partial.state).toBe("benefits-partial");
    const retry = await service.fulfillBenefits({ attributionId: claimed.attribution.id });
    expect(retry.state).toBe("benefits-partial");
    expect(grants).toHaveLength(1);
  });

  it("rejects qualification failures with a distinct problem and releases budget", async () => {
    const { service, store } = serviceWith({
      qualification: () => ({ qualified: false, reason: "no qualifying purchase in window" }),
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const claimed = await service.claimAttribution({ token, recipient: recipient() });
    await expect(
      service.qualifyAttribution({ attributionId: claimed.attribution.id, recipient: recipient() }),
    ).rejects.toBeInstanceOf(ReferralQualificationRejectedProblem);
    const stored = await store.getAttribution(claimed.attribution.id);
    expect(stored?.state).toBe("rejected");
    // A separate live reservation makes a second release observable.
    await service.claimAttribution({ token, recipient: recipient("other") });
    await expect(
      service.qualifyAttribution({ attributionId: claimed.attribution.id, recipient: recipient() }),
    ).rejects.toBeInstanceOf(ReferralAttributionStateConflictProblem);
    expect(await store.readBudgetReserved("referral-welcome", 1)).toBe("20");
    expect(
      (await store.listAudits()).filter((entry) => entry.action === "attribution.rejected"),
    ).toHaveLength(1);
  });

  it("recovers pending attributions after restart without duplicating benefits", async () => {
    const { service } = serviceWith();
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const claimed = await service.claimAttribution({ token, recipient: recipient() });
    const pending = await service.recoverPendingAttributions({});
    expect(pending.map((entry) => entry.id)).toContain(claimed.attribution.id);
    await service.qualifyAttribution({
      attributionId: claimed.attribution.id,
      recipient: recipient(),
    });
    const fulfilled = await service.fulfillBenefits({ attributionId: claimed.attribution.id });
    expect(fulfilled.state).toBe("fulfilled");
    const afterRestart = await service.recoverPendingAttributions({});
    expect(afterRestart.map((entry) => entry.id)).not.toContain(claimed.attribution.id);
  });

  it("keeps array recovery available for stores that lack paginated recovery", async () => {
    const store = new InMemoryReferralStore();
    Object.defineProperty(store, "listAttributionsPage", { value: undefined });
    const { service } = serviceWith({ store });

    await expect(service.recoverPendingAttributions()).resolves.toEqual([]);
    await expect(service.recoverPendingAttributionsPage()).rejects.toBeInstanceOf(
      ReferralRecoveryPagingUnsupportedProblem,
    );
  });

  it("keeps distinct in-memory attribution IDs on either side of a recovery cursor", async () => {
    const { service } = serviceWith({
      novelty: () => ({ novelty: "unknown", reason: "no signup evidence" }),
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    for (const [index, id] of ["\uFFFD", "\uD800", "Z", "\u{10000}"].entries()) {
      await service.claimAttribution({
        token,
        recipient: recipient(`recipient-${index}`),
        attributionId: id,
      });
    }

    const first = await service.recoverPendingAttributionsPage({ limit: 2 });
    expect(first.attributions.map(({ id }) => id)).toEqual(["Z", "\uD800"]);
    expect(first.nextCursor).toBe("\uD800");
    const next = await service.recoverPendingAttributionsPage({
      after: first.nextCursor ?? undefined,
    });
    expect(next.attributions.map(({ id }) => id)).toEqual(["\uFFFD", "\u{10000}"]);
    expect(next.nextCursor).toBeNull();
  });

  it("applies scope filtering only to paginated attribution reads", async () => {
    const { service } = serviceWith({
      novelty: () => ({ novelty: "unknown", reason: "no signup evidence" }),
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const { attribution } = await service.claimAttribution({ token, recipient: recipient() });
    const filter = { states: ["held"] as const, scope: { ...SCOPE, tenantId: "another-tenant" } };

    await expect(service.listAttributions(filter)).resolves.toEqual([attribution]);
    await expect(service.recoverPendingAttributionsPage(filter)).resolves.toEqual({
      attributions: [],
      nextCursor: null,
    });
    await expect(
      service.recoverPendingAttributionsPage({ ...filter, after: null as unknown as string }),
    ).rejects.toBeInstanceOf(InvalidReferralProgramProblem);
  });

  it("finds payout work beyond 1,000 held attributions through bounded recovery pages", async () => {
    const { service, store } = serviceWith({
      novelty: ({ recipient }) =>
        recipient.id === "held"
          ? { novelty: "unknown", reason: "no signup evidence" }
          : { novelty: "new", reason: "confirmed signup" },
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const { attribution: held } = await service.claimAttribution({
      token,
      recipient: recipient("held"),
      attributionId: "held-0000",
    });
    const heldIds = Array.from(
      { length: 1001 },
      (_, index) => `held-${String(index).padStart(4, "0")}`,
    );
    await store.transact(async (tx) => {
      for (const id of heldIds.slice(1)) {
        await tx.saveAttribution({ ...held, id, recipient: recipient(id) }, id);
      }
    });
    const { attribution: pending } = await service.claimAttribution({
      token,
      recipient: recipient("pending"),
      attributionId: "pending",
    });
    await service.qualifyAttribution({
      attributionId: pending.id,
      recipient: recipient("pending"),
    });

    const first = await service.recoverPendingAttributionsPage();
    expect(first.attributions.map(({ id }) => id)).toEqual(heldIds.slice(0, 100));
    expect(first.nextCursor).toBe("held-0099");
    await store.transact(async (tx) => {
      const anchor = await tx.getAttribution("held-0099");
      if (!anchor) throw new Error("missing recovery cursor fixture");
      await tx.compareAndSetAttribution(anchor.id, ["held"], { ...anchor, state: "rejected" });
    });
    const last = await serviceWith({ store }).service.recoverPendingAttributionsPage({
      limit: 1000,
      after: first.nextCursor ?? undefined,
    });
    expect(last.attributions.map(({ id }) => id)).toEqual([...heldIds.slice(100), pending.id]);
    expect(last.attributions.at(-1)?.state).toBe("benefits-pending");
    expect(last.nextCursor).toBeNull();
  });

  it("keeps receipt limits across revisions and unlocks a fresh explicit cycle", async () => {
    const { service } = serviceWith({ novelty: () => ({ novelty: "new", reason: "new" }) });
    await service.registerProgram(programInput());
    const firstLink = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const firstClaim = await service.claimAttribution({
      token: firstLink.token,
      recipient: recipient(),
    });
    await service.qualifyAttribution({
      attributionId: firstClaim.attribution.id,
      recipient: recipient(),
    });
    await service.fulfillBenefits({ attributionId: firstClaim.attribution.id });
    await service.registerProgram({ ...programInput(), version: 2 });
    const secondLink = await service.createReferralLink({
      programId: "referral-welcome",
      programVersion: 2,
      referrer: { ...SCOPE, kind: "customer", id: "referrer-2" },
    });
    await expect(
      service.claimAttribution({ token: secondLink.token, recipient: recipient() }),
    ).rejects.toBeInstanceOf(ReferralDuplicateClaimProblem);
    await service.registerProgram({
      ...programInput(),
      version: 3,
      benefitCycleId: "cycle-2",
      idempotencyKey: "program:referral-welcome:3",
    });
    const thirdLink = await service.createReferralLink({
      programId: "referral-welcome",
      programVersion: 3,
      referrer: { ...SCOPE, kind: "customer", id: "referrer-3" },
    });
    const thirdClaim = await service.claimAttribution({
      token: thirdLink.token,
      recipient: recipient("recipient-2"),
    });
    expect(thirdClaim.firstValid).toBe(true);
  });

  it("admits only one preclaimed referral per subject and replays its existing receipts", async () => {
    const grants: string[] = [];
    const { service, store } = serviceWith({
      fulfillment: {
        ...fulfillmentOk(),
        fulfill: async ({ idempotencyKey }) => {
          grants.push(idempotencyKey);
          return { outcome: "granted", grantRef: `grant:${idempotencyKey}` };
        },
      },
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const first = await service.claimAttribution({ token, recipient: recipient("one") });
    const second = await service.claimAttribution({ token, recipient: recipient("two") });
    const input = { attributionId: first.attribution.id, recipient: recipient("one") };
    const qualified = await service.qualifyAttribution(input);
    expect(await service.qualifyAttribution(input)).toEqual(qualified);
    await expect(
      service.qualifyAttribution({
        attributionId: second.attribution.id,
        recipient: recipient("two"),
      }),
    ).rejects.toBeInstanceOf(ReferralSubjectLimitReachedProblem);
    expect((await store.getAttribution(second.attribution.id))?.state).toBe("claimed");
    expect(await service.listBenefitIntents({ attributionId: second.attribution.id })).toEqual([]);
    expect(await store.transact((tx) => tx.readBudgetReserved("referral-welcome", 1))).toBe("40");
    const fulfilled = await service.fulfillBenefits({ attributionId: first.attribution.id });
    expect(await service.fulfillBenefits({ attributionId: first.attribution.id })).toEqual(
      fulfilled,
    );
    expect(grants).toEqual([
      `referral-benefit:${first.attribution.id}:referrer`,
      `referral-benefit:${first.attribution.id}:recipient`,
    ]);
  });

  it("uses one admission lock order for opposite roles with additional subject metadata", async () => {
    class AdmissionStore extends InMemoryReferralStore {
      readonly orders: string[][] = [];
      override transact<T>(work: (tx: ReferralTx) => Promise<T>): Promise<T> {
        return super.transact((tx) => {
          const order: string[] = [];
          this.orders.push(order);
          const count = tx.countSubjectReceipts.bind(tx);
          tx.countSubjectReceipts = (...args) => {
            order.push(args[2].id);
            return count(...args);
          };
          return work(tx);
        });
      }
    }
    const store = new AdmissionStore();
    const { service } = serviceWith({ store });
    await service.registerProgram({ ...programInput(), perSubjectLimit: 2 });
    const a = { ...recipient("a"), alias: "first" };
    const b = { ...recipient("b"), alias: "second" };
    const firstLink = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: a,
    });
    const secondLink = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: b,
    });
    const first = await service.claimAttribution({
      token: firstLink.token,
      recipient: recipient("b"),
    });
    const second = await service.claimAttribution({
      token: secondLink.token,
      recipient: recipient("a"),
    });
    store.orders.length = 0;
    await service.qualifyAttribution({
      attributionId: first.attribution.id,
      recipient: recipient("b"),
    });
    await service.qualifyAttribution({
      attributionId: second.attribution.id,
      recipient: recipient("a"),
    });
    // countSubjectReceipts is the storage admission-lock boundary: the same
    // pair must acquire the same order even when their business roles reverse.
    expect(store.orders).toEqual([
      ["a", "b"],
      ["a", "b"],
    ]);
  });

  it.each(["rejected", "expired", "benefits-partial", "indeterminate"] as const)(
    "applies subject limit semantics after %s",
    async (state) => {
      const { service, store } = serviceWith({
        qualification: ({ recipient: who }) =>
          who.id === "one" && state === "rejected"
            ? { qualified: false, reason: "not eligible" }
            : {
                qualified: true,
                sourceEventId: "purchase",
                qualifyingAction: "first-purchase",
                eligibleReason: "paid",
              },
        fulfillment: {
          ...fulfillmentOk(),
          fulfill: async ({ intent }) =>
            intent.side === "referrer"
              ? { outcome: "granted", grantRef: "grant-one" }
              : state === "indeterminate"
                ? { outcome: "unknown", reason: "response lost" }
                : { outcome: "failed", reason: "temporarily unavailable", retryable: true },
        },
      });
      await service.registerProgram(programInput());
      const { token } = await service.createReferralLink({
        programId: "referral-welcome",
        referrer: referrer(),
      });
      const first = await service.claimAttribution({ token, recipient: recipient("one") });
      const second = await service.claimAttribution({ token, recipient: recipient("two") });
      const qualification = service.qualifyAttribution({
        attributionId: first.attribution.id,
        recipient: recipient("one"),
        ...(state === "expired" ? { now: new Date("2026-03-04T00:00:00Z") } : {}),
      });
      if (state === "rejected")
        await expect(qualification).rejects.toBeInstanceOf(ReferralQualificationRejectedProblem);
      else await qualification;
      if (state === "benefits-partial" || state === "indeterminate")
        await service.fulfillBenefits({ attributionId: first.attribution.id });
      expect((await store.getAttribution(first.attribution.id))?.state).toBe(state);
      const next = service.qualifyAttribution({
        attributionId: second.attribution.id,
        recipient: recipient("two"),
      });
      if (state === "rejected" || state === "expired") {
        expect((await next).state).toBe("benefits-pending");
        expect(await store.transact((tx) => tx.readBudgetReserved("referral-welcome", 1))).toBe(
          "20",
        );
      } else {
        await expect(next).rejects.toBeInstanceOf(ReferralSubjectLimitReachedProblem);
        expect(await service.listBenefitIntents({ attributionId: second.attribution.id })).toEqual(
          [],
        );
        expect(await store.transact((tx) => tx.readBudgetReserved("referral-welcome", 1))).toBe(
          "40",
        );
      }
    },
  );

  it.each(["revision", "cycle", "family", "tenant"] as const)(
    "scopes subject limits by %s",
    async (boundary) => {
      const { service } = serviceWith();
      const base = programInput();
      await service.registerProgram(base);
      const { token } = await service.createReferralLink({
        programId: base.id,
        referrer: referrer(),
      });
      const first = await service.claimAttribution({ token, recipient: recipient("one") });
      const nextProgram = {
        ...base,
        version: 2,
        idempotencyKey: "program-two",
        ...(boundary === "cycle" ? { benefitCycleId: "cycle-two" } : {}),
        ...(boundary === "family" ? { familyId: "family-two" } : {}),
      };
      await service.registerProgram(nextProgram);
      const nextReferrer = {
        ...referrer(),
        ...(boundary === "tenant" ? { tenantId: "tenant-b" } : {}),
      };
      const nextRecipient = { ...recipient("two"), tenantId: nextReferrer.tenantId };
      const secondLink = await service.createReferralLink({
        programId: base.id,
        programVersion: 2,
        referrer: nextReferrer,
      });
      const second = await service.claimAttribution({
        token: secondLink.token,
        recipient: nextRecipient,
      });
      await service.qualifyAttribution({
        attributionId: first.attribution.id,
        recipient: recipient("one"),
      });
      const next = service.qualifyAttribution({
        attributionId: second.attribution.id,
        recipient: nextRecipient,
      });
      if (boundary === "revision")
        await expect(next).rejects.toBeInstanceOf(ReferralSubjectLimitReachedProblem);
      else expect((await next).state).toBe("benefits-pending");
    },
  );

  it("counts the recipient's earlier referrer receipt in the same family and cycle", async () => {
    const { service } = serviceWith();
    await service.registerProgram(programInput());
    const linkA = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: recipient("shared"),
    });
    const first = await service.claimAttribution({
      token: linkA.token,
      recipient: recipient("one"),
    });
    const linkB = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const second = await service.claimAttribution({
      token: linkB.token,
      recipient: recipient("shared"),
    });
    await service.qualifyAttribution({
      attributionId: first.attribution.id,
      recipient: recipient("one"),
    });
    await expect(
      service.qualifyAttribution({
        attributionId: second.attribution.id,
        recipient: recipient("shared"),
      }),
    ).rejects.toThrow("recipient already reached the limit");
  });

  it("derives cycle index from the referrer's confirmed attribution chain", async () => {
    const { service } = serviceWith();
    await service.registerProgram({ ...programInput(), perSubjectLimit: 5 });
    const invite = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const first = await service.claimAttribution({ token: invite.token, recipient: recipient() });
    expect(first.attribution.cycleIndex).toBe(1);
    await service.qualifyAttribution({
      attributionId: first.attribution.id,
      recipient: recipient(),
    });
    await service.fulfillBenefits({ attributionId: first.attribution.id });
    const chain = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: recipient(),
    });
    const second = await service.claimAttribution({
      token: chain.token,
      recipient: recipient("recipient-2"),
    });
    expect(second.attribution.cycleIndex).toBe(2);
  });

  it("counts real clicks instead of reporting acquisition as success", async () => {
    const { service } = serviceWith();
    await service.registerProgram(programInput());
    const { link, token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    for (let index = 0; index < 100; index += 1) {
      await service.recordClick({ linkId: link.id });
    }
    const claimed = await service.claimAttribution({ token, recipient: recipient() });
    await service.qualifyAttribution({
      attributionId: claimed.attribution.id,
      recipient: recipient(),
    });
    await service.fulfillBenefits({ attributionId: claimed.attribution.id });
    const funnel = await service.funnelCounts({ programId: "referral-welcome" });
    expect(funnel.clicks).toBe(100);
    expect(funnel.qualified).toBe(1);
    expect(funnel.fulfilled).toBe(1);
    expect(funnel.clicks).not.toBe(funnel.fulfilled);
  });

  it("retains signup and qualification after an unknown payout and operator rejection", async () => {
    const { service } = serviceWith({
      store: new InMemoryReferralStore(),
      fulfillment: {
        fulfill: async () => ({ outcome: "unknown", reason: "response lost" }),
        check: async () => null,
      },
    });
    const program = programInput();
    await service.registerProgram(program);
    const { token } = await service.createReferralLink({
      programId: program.id,
      referrer: referrer(),
    });
    const { attribution } = await service.claimAttribution({ token, recipient: recipient() });
    const attributionId = attribution.id;
    const expected = { clicks: 0, claims: 1, signups: 1, qualified: 1, fulfilled: 0 };

    const qualified = await service.qualifyAttribution({ attributionId, recipient: recipient() });
    expect(qualified.state).toBe("benefits-pending");
    await expect(service.funnelCounts({ programId: program.id })).resolves.toEqual(expected);

    const uncertain = await service.fulfillBenefits({ attributionId });
    expect(uncertain.state).toBe("indeterminate");
    expect(uncertain.qualification).toEqual(qualified.qualification);
    await expect(service.funnelCounts({ programId: program.id })).resolves.toEqual(expected);

    const rejected = await service.resolveIndeterminateBenefits({
      attributionId,
      decision: "rejected",
      actorId: "operator-1",
      reason: "verified no payout occurred",
    });
    expect(rejected.state).toBe("rejected");
    expect(rejected.qualification).toEqual(qualified.qualification);
    await expect(service.funnelCounts({ programId: program.id })).resolves.toEqual(expected);
  });

  it("cancels a pending side and returns a granted side with explicit policy", async () => {
    const { service } = serviceWith();
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const claimed = await service.claimAttribution({ token, recipient: recipient() });
    await service.qualifyAttribution({
      attributionId: claimed.attribution.id,
      recipient: recipient(),
    });
    const canceled = await service.cancelBenefitSide({
      attributionId: claimed.attribution.id,
      side: "recipient",
      actorId: "operator-1",
      reason: "recipient asked to decline",
      policy: "voluntary-decline",
    });
    expect(canceled.state).toBe("benefits-partial");
    await expect(service.hasReturnableBenefit(claimed.attribution.id)).resolves.toBe(false);
    await expect(service.funnelCounts({ programId: "referral-welcome" })).resolves.toEqual({
      clicks: 0,
      claims: 1,
      signups: 1,
      qualified: 1,
      fulfilled: 0,
    });
    const intents = await service.listBenefitIntents({ attributionId: claimed.attribution.id });
    expect(intents.find((intent) => intent.side === "recipient")?.status).toBe("canceled");
    const fulfilled = await service.fulfillBenefits({ attributionId: claimed.attribution.id });
    expect(fulfilled.state).toBe("fulfilled");
    await expect(service.hasReturnableBenefit(claimed.attribution.id)).resolves.toBe(true);
    const returned = await service.returnBenefitSide({
      attributionId: claimed.attribution.id,
      side: "referrer",
      policy: "fraud-reversal",
      actorId: "operator-1",
      reason: "confirmed abuse after payout",
    });
    expect(returned.state).toBe("fulfilled");
    const afterReturn = await service.listBenefitIntents({
      attributionId: claimed.attribution.id,
    });
    expect(afterReturn.find((intent) => intent.side === "referrer")?.status).toBe("returned");
    await expect(service.hasReturnableBenefit(claimed.attribution.id)).resolves.toBe(false);
    await expect(service.funnelCounts({ programId: "referral-welcome" })).resolves.toEqual({
      clicks: 0,
      claims: 1,
      signups: 1,
      qualified: 1,
      fulfilled: 1,
    });
  });

  it("rejects benefit return when fulfillment has no reverse support", async () => {
    const { service } = serviceWith({
      fulfillment: {
        fulfill: async ({ idempotencyKey }) => ({
          outcome: "granted",
          grantRef: `grant:${idempotencyKey}`,
        }),
        check: async () => null,
      },
    });
    await service.registerProgram(programInput());
    const { token } = await service.createReferralLink({
      programId: "referral-welcome",
      referrer: referrer(),
    });
    const claimed = await service.claimAttribution({ token, recipient: recipient() });
    await service.qualifyAttribution({
      attributionId: claimed.attribution.id,
      recipient: recipient(),
    });
    await service.fulfillBenefits({ attributionId: claimed.attribution.id });
    await expect(service.hasReturnableBenefit(claimed.attribution.id)).resolves.toBe(false);
    await expect(
      service.returnBenefitSide({
        attributionId: claimed.attribution.id,
        side: "referrer",
        policy: "fraud-reversal",
        actorId: "operator-1",
        reason: "confirmed abuse after payout",
      }),
    ).rejects.toBeInstanceOf(ReferralBenefitFailedProblem);
  });
});

describe("ReferralService granting recovery", () => {
  const now = new Date("2026-02-01T00:00:00Z");
  const scope = { appId: "shop", environment: "test", tenantId: "tenant", kind: "customer" };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function claimSetup(
    fulfillment: ReferralFulfillmentPort,
    options: { unknownNovelty?: boolean; noBenefitSide?: ReferralBenefitSide } = {},
  ) {
    const store = new InMemoryReferralStore();
    const restart = () =>
      new ReferralService({
        store,
        tokens: {
          generateToken: () => "test-token",
          hashToken: (token) => createHash("sha256").update(token).digest("hex"),
        },
        novelty: () => ({ novelty: options.unknownNovelty ? "unknown" : "new", reason: "signup" }),
        qualification: () => ({
          qualified: true,
          sourceEventId: "purchase",
          qualifyingAction: "purchase",
          eligibleReason: "paid",
        }),
        fulfillment,
        clock: () => now,
      });
    const service = restart();
    await service.registerProgram({
      id: "program",
      version: 1,
      benefitCycleId: "cycle",
      conversionWindowMs: 86400000,
      qualifyingAction: "purchase",
      referrerBenefit:
        options.noBenefitSide === "referrer"
          ? { kind: "none" }
          : { kind: "trial-credits", creditAmount: "7" },
      recipientBenefit:
        options.noBenefitSide === "recipient"
          ? { kind: "none" }
          : { kind: "trial-credits", creditAmount: "3" },
      startsAt: new Date("2026-01-01Z"),
      endsAt: new Date("2027-01-01Z"),
      perSubjectLimit: 1,
      budgetTotal: "20",
      budgetPerAttribution: "10",
      actorId: "operator",
      reason: "launch",
      idempotencyKey: "program",
    });
    const recipient = { ...scope, id: "recipient" };
    const { token } = await service.createReferralLink({
      programId: "program",
      referrer: { ...scope, id: "referrer" },
    });
    const { attribution } = await service.claimAttribution({ token, recipient });
    return { service, store, restart, attributionId: attribution.id, recipient };
  }

  async function setup(fulfillment: ReferralFulfillmentPort) {
    const seeded = await claimSetup(fulfillment);
    const { service, store, attributionId, recipient } = seeded;
    await service.qualifyAttribution({ attributionId, recipient });
    const intents = await service.listBenefitIntents({ attributionId });
    const referrer = intents.find((intent) => intent.side === "referrer")!;
    await store.transact((tx) =>
      tx.compareAndSetBenefitIntent(referrer.id, ["pending"], { status: "granting" }, now),
    );
    return { ...seeded, referrer };
  }

  function port() {
    const payments = new Map<string, string>();
    const calls: string[] = [];
    const fulfillment: ReferralFulfillmentPort = {
      fulfill: async ({ idempotencyKey }) => {
        calls.push(idempotencyKey);
        const receipt = payments.get(idempotencyKey) ?? `receipt:${idempotencyKey}`;
        payments.set(idempotencyKey, receipt);
        return { outcome: "granted", grantRef: receipt };
      },
      check: async ({ idempotencyKey }) => {
        const grantRef = payments.get(idempotencyKey);
        return grantRef ? { grantRef } : null;
      },
    };
    return { fulfillment, calls, payments };
  }

  it.each([false, true])(
    "does not grant unqualified attributions (unknown novelty: %s)",
    async (unknownNovelty) => {
      const { fulfillment, calls } = port();
      const { restart, store, attributionId } = await claimSetup(fulfillment, { unknownNovelty });
      expect((await restart().reconcileBenefits({ attributionId })).state).toBe(
        unknownNovelty ? "held" : "claimed",
      );
      expect(await store.listBenefitIntents({ attributionId })).toEqual([]);
      expect(calls).toEqual([]);
    },
  );

  it("finishes both sides after restart between granting persistence and the external call", async () => {
    const { fulfillment, calls, payments } = port();
    const { restart, attributionId, referrer } = await setup(fulfillment);
    expect((await restart().reconcileBenefits({ attributionId })).state).toBe("fulfilled");
    expect(calls).toContain(referrer.idempotencyKey);
    expect(payments.size).toBe(2);
    expect((await restart().reconcileBenefits({ attributionId })).state).toBe("fulfilled");
    expect(calls).toHaveLength(2);
  });

  it("uses a durable receipt after response loss without invoking fulfillment for that side", async () => {
    const { fulfillment, calls, payments } = port();
    const { restart, attributionId, referrer } = await setup(fulfillment);
    payments.set(referrer.idempotencyKey, "previous-grant");
    expect((await restart().reconcileBenefits({ attributionId })).state).toBe("fulfilled");
    expect(calls).not.toContain(referrer.idempotencyKey);
    expect(payments.size).toBe(2);
  });

  it.each(["unknown", "failed", "skipped", "granted", "throw"] as const)(
    "fences a late %s response after a second recovery completes the same idempotent grant",
    async (late) => {
      const { fulfillment, calls, payments } = port();
      const started = deferred<void>();
      const finish = deferred<ReferralFulfillmentResult>();
      let first = true;
      const original = fulfillment.fulfill;
      fulfillment.fulfill = async (input) => {
        if (input.intent.side === "referrer" && first) {
          first = false;
          // The external system has committed, but its response and check visibility lag.
          const result = await original(input);
          started.resolve();
          await finish.promise;
          if (late === "throw") throw new Error("lost response");
          return late === "granted" ? result : { outcome: late, reason: "late result" };
        }
        return original(input);
      };
      fulfillment.check = async () => null;
      const { restart, store, attributionId, referrer } = await setup(fulfillment);
      const old = restart().reconcileBenefits({ attributionId });
      const settled = old.then(
        () => null,
        (error: unknown) => error,
      );
      await started.promise;
      expect((await restart().reconcileBenefits({ attributionId })).state).toBe("fulfilled");
      finish.resolve({ outcome: "unknown", reason: "release" });
      await settled;
      expect((await store.getBenefitIntent(referrer.id))?.status).toBe("granted");
      expect((await store.getAttribution(attributionId))?.state).toBe("fulfilled");
      expect(payments.size).toBe(2);
      expect(calls.filter((key) => key === referrer.idempotencyKey)).toHaveLength(2);
      expect(await store.readBudgetReserved("program", 1)).toBe("10");
      expect(
        (await store.listAudits()).filter((entry) => entry.action === "benefit.granted"),
      ).toHaveLength(2);
    },
  );

  it("fences a superseded response while the current recovery is still granting", async () => {
    const { fulfillment, payments } = port();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    const firstFinish = deferred<ReferralFulfillmentResult>();
    const secondFinish = deferred<ReferralFulfillmentResult>();
    const original = fulfillment.fulfill;
    let attempts = 0;
    fulfillment.fulfill = async (input) => {
      if (input.intent.side !== "referrer") return original(input);
      const attempt = ++attempts;
      const result = await original(input);
      if (attempt === 1) {
        firstStarted.resolve();
        return firstFinish.promise;
      }
      secondStarted.resolve();
      await secondFinish.promise;
      return result;
    };
    fulfillment.check = async () => null;
    const { restart, store, attributionId, referrer } = await setup(fulfillment);
    const old = restart().reconcileBenefits({ attributionId });
    await firstStarted.promise;
    const current = restart().reconcileBenefits({ attributionId });
    await secondStarted.promise;
    firstFinish.resolve({ outcome: "unknown", reason: "superseded timeout" });
    await old;
    expect((await store.getBenefitIntent(referrer.id))?.status).toBe("granting");
    secondFinish.resolve({ outcome: "granted", grantRef: "release" });
    expect((await current).state).toBe("fulfilled");
    expect(payments.size).toBe(2);
    expect(await store.readBudgetReserved("program", 1)).toBe("10");
  });

  it("lets only one of two recoveries claim the same observed granting attempt", async () => {
    const { fulfillment, calls, payments } = port();
    const checksStarted = deferred<void>();
    const releaseChecks = deferred<void>();
    let checks = 0;
    fulfillment.check = async () => {
      if (++checks === 2) checksStarted.resolve();
      await releaseChecks.promise;
      return null;
    };
    const { restart, attributionId, referrer } = await setup(fulfillment);
    const left = restart().reconcileBenefits({ attributionId });
    const right = restart().reconcileBenefits({ attributionId });
    await checksStarted.promise;
    releaseChecks.resolve();
    const results = await Promise.all([left, right]);
    expect(results.some((result) => result.state === "fulfilled")).toBe(true);
    expect(calls.filter((key) => key === referrer.idempotencyKey)).toHaveLength(1);
    expect(payments.size).toBe(2);
    expect((await restart().reconcileBenefits({ attributionId })).state).toBe("fulfilled");
  });

  it("posts one real ledger grant per side when a response is lost and recovery overlaps", async () => {
    const ledger = new CreditLedgerService({
      store: new InMemoryCreditLedgerStore(),
      eventDelivery: "development",
      clock: () => now,
    });
    const referrerAccount = (
      await ledger.openAccount({
        tenantId: "tenant",
        idempotencyKey: "open-referrer",
        walletKey: "referrer",
        reference: { type: "test", id: "referrer" },
      })
    ).account.id;
    const recipientAccount = (
      await ledger.openAccount({
        tenantId: "tenant",
        idempotencyKey: "open-recipient",
        walletKey: "recipient",
        reference: { type: "test", id: "recipient" },
      })
    ).account.id;
    const adapter = new FirstPartyReferralCreditGrantAdapter({
      ledger,
      resolveAccount: ({ side }) => (side === "referrer" ? referrerAccount : recipientAccount),
    });
    const started = deferred<void>();
    const release = deferred<void>();
    let first = true;
    const fulfillment: ReferralFulfillmentPort = {
      check: async () => null,
      fulfill: async (input) => {
        const result = await adapter.fulfill(input);
        if (input.intent.side === "referrer" && first) {
          first = false;
          started.resolve();
          await release.promise;
          return { outcome: "unknown", reason: "response lost after commit" };
        }
        return result;
      },
    };
    const { restart, attributionId } = await setup(fulfillment);
    const pending = restart().reconcileBenefits({ attributionId });
    await started.promise;
    expect((await restart().reconcileBenefits({ attributionId })).state).toBe("fulfilled");
    release.resolve();
    await pending;
    const referrerHistory = await ledger.getHistory(referrerAccount, { limit: 100 });
    const recipientHistory = await ledger.getHistory(recipientAccount, { limit: 100 });
    expect(
      referrerHistory.transactions.filter((tx) => tx.kind === "grant").map((tx) => tx.amount),
    ).toEqual(["7"]);
    expect(
      recipientHistory.transactions.filter((tx) => tx.kind === "grant").map((tx) => tx.amount),
    ).toEqual(["3"]);
  });

  it.each([
    ["referrer", "recipient"],
    ["recipient", "referrer"],
  ] as const)(
    "settles only the %s grant when %s has no benefit",
    async (payable, noBenefitSide) => {
      const fulfill = vi.fn<ReferralFulfillmentPort["fulfill"]>().mockResolvedValue({
        outcome: "unknown",
        reason: "grant response lost",
      });
      const { service, store, attributionId, recipient } = await claimSetup(
        { fulfill, check: async () => null },
        { noBenefitSide },
      );
      await service.qualifyAttribution({ attributionId, recipient });
      expect((await service.fulfillBenefits({ attributionId })).state).toBe("indeterminate");
      const skipped = (await store.listBenefitIntents({ attributionId })).find(
        (intent) => intent.side === noBenefitSide,
      );
      expect(skipped?.status).toBe("skipped");

      const fulfilled = await service.resolveIndeterminateBenefits({
        attributionId,
        decision: "fulfilled",
        grantRefs: { [payable]: "verified-grant" },
        actorId: "operator",
        reason: "verified ledger receipt",
      });

      expect(fulfilled.state).toBe("fulfilled");
      expect(await store.getAttribution(attributionId)).toEqual(fulfilled);
      expect(await store.listBenefitIntents({ attributionId })).toEqual(
        expect.arrayContaining([
          skipped,
          expect.objectContaining({
            side: payable,
            status: "granted",
            receipt: "verified-grant",
          }),
        ]),
      );
      expect(fulfill.mock.calls.map(([input]) => input.intent.side)).toEqual([payable]);
      expect(await store.listAudits()).toContainEqual(
        expect.objectContaining({
          action: "attribution.fulfilled-by-operator",
          targetId: attributionId,
          actorId: "operator",
          reason: "verified ledger receipt",
        }),
      );
    },
  );

  it("requires proof for every uncertain intent before recording any settlement", async () => {
    const { service, store, attributionId, recipient } = await claimSetup({
      fulfill: async () => ({ outcome: "unknown", reason: "grant response lost" }),
      check: async () => null,
    });
    await service.qualifyAttribution({ attributionId, recipient });
    const attribution = await service.fulfillBenefits({ attributionId });
    expect(attribution.state).toBe("indeterminate");
    const intents = await store.listBenefitIntents({ attributionId });
    expect(intents.map((intent) => intent.status)).toEqual(["unknown", "unknown"]);
    const audits = await store.listAudits();
    const decision = {
      attributionId,
      decision: "fulfilled" as const,
      actorId: "operator",
      reason: "verified ledger receipts",
    };
    for (const grantRefs of [
      { referrer: "referrer-grant" },
      { recipient: "recipient-grant", referrer: " " },
    ]) {
      await expect(
        service.resolveIndeterminateBenefits({ ...decision, grantRefs }),
      ).rejects.toBeInstanceOf(InvalidReferralProgramProblem);
      expect(await store.getAttribution(attributionId)).toEqual(attribution);
      expect(await store.listBenefitIntents({ attributionId })).toEqual(intents);
      expect(await store.listAudits()).toEqual(audits);
    }

    expect(
      (
        await service.resolveIndeterminateBenefits({
          ...decision,
          grantRefs: { referrer: "referrer-grant", recipient: "recipient-grant" },
        })
      ).state,
    ).toBe("fulfilled");
    expect(await store.listBenefitIntents({ attributionId })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ side: "referrer", status: "granted", receipt: "referrer-grant" }),
        expect.objectContaining({
          side: "recipient",
          status: "granted",
          receipt: "recipient-grant",
        }),
      ]),
    );
  });

  it("retains the previously granted side without requiring another receipt", async () => {
    const { service, store, attributionId, recipient } = await claimSetup({
      fulfill: async ({ intent }) =>
        intent.side === "referrer"
          ? { outcome: "granted", grantRef: "original-grant" }
          : { outcome: "unknown", reason: "grant response lost" },
      check: async () => null,
    });
    await service.qualifyAttribution({ attributionId, recipient });
    expect((await service.fulfillBenefits({ attributionId })).state).toBe("indeterminate");
    const granted = (await store.listBenefitIntents({ attributionId })).find(
      (intent) => intent.side === "referrer",
    );
    expect(granted).toMatchObject({ status: "granted", receipt: "original-grant" });

    const fulfilled = await service.resolveIndeterminateBenefits({
      attributionId,
      decision: "fulfilled",
      grantRefs: { recipient: "verified-recipient-grant" },
      actorId: "operator",
      reason: "verified ledger receipt",
    });

    expect(fulfilled.state).toBe("fulfilled");
    expect(await store.listBenefitIntents({ attributionId })).toEqual(
      expect.arrayContaining([
        granted,
        expect.objectContaining({
          side: "recipient",
          status: "granted",
          receipt: "verified-recipient-grant",
        }),
      ]),
    );
  });

  it("preserves operator fulfillment when a receipt check returns after settlement", async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const calls: string[] = [];
    const fulfillment: ReferralFulfillmentPort = {
      fulfill: async ({ intent }) => {
        calls.push(intent.side);
        if (intent.side === "referrer") throw new Error("response lost");
        return { outcome: "granted", grantRef: "unexpected-recipient-grant" };
      },
      check: async () => {
        started.resolve();
        await release.promise;
        return { grantRef: "settled-referrer" };
      },
    };
    const { service, restart, store, attributionId, recipient } = await claimSetup(fulfillment);
    await service.qualifyAttribution({ attributionId, recipient });
    await expect(service.fulfillBenefits({ attributionId })).rejects.toThrow("response lost");
    expect((await store.getAttribution(attributionId))?.state).toBe("indeterminate");
    const intents = await store.listBenefitIntents({ attributionId });
    expect(intents).toContainEqual(
      expect.objectContaining({ side: "recipient", status: "pending" }),
    );
    await expect(
      service.resolveIndeterminateBenefits({
        attributionId,
        decision: "fulfilled",
        grantRefs: { referrer: "settled-referrer" },
        actorId: "operator",
        reason: "only the referrer grant is verified",
      }),
    ).rejects.toBeInstanceOf(InvalidReferralProgramProblem);
    expect(await store.listBenefitIntents({ attributionId })).toEqual(intents);
    expect((await store.getAttribution(attributionId))?.state).toBe("indeterminate");
    const pending = restart().reconcileBenefits({ attributionId });
    await started.promise;
    await restart().resolveIndeterminateBenefits({
      attributionId,
      decision: "fulfilled",
      grantRefs: { referrer: "settled-referrer", recipient: "settled-recipient" },
      actorId: "operator",
      reason: "verified external settlement of both sides",
    });
    release.resolve();
    expect((await pending).state).toBe("fulfilled");
    expect(calls).toEqual(["referrer"]);
    expect(await store.readBudgetReserved("program", 1)).toBe("10");
  });

  it("preserves an operator rejection and released budget when an older grant completes late", async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const fulfillment: ReferralFulfillmentPort = {
      check: async () => null,
      fulfill: async () => {
        started.resolve();
        await release.promise;
        return { outcome: "granted", grantRef: "late-grant" };
      },
    };
    const { restart, store, attributionId } = await setup(fulfillment);
    const recipientIntent = (await store.listBenefitIntents({ attributionId })).find(
      (intent) => intent.side === "recipient",
    )!;
    await store.transact((tx) =>
      tx.compareAndSetBenefitIntent(
        recipientIntent.id,
        ["pending"],
        { status: "unknown", reason: "prior uncertain call" },
        now,
      ),
    );
    const pending = restart().reconcileBenefits({ attributionId });
    await started.promise;
    expect((await restart().fulfillBenefits({ attributionId })).state).toBe("indeterminate");
    await restart().resolveIndeterminateBenefits({
      attributionId,
      decision: "rejected",
      actorId: "operator",
      reason: "manual external settlement",
    });
    release.resolve();
    expect((await pending).state).toBe("rejected");
    expect(await store.readBudgetReserved("program", 1)).toBe("0");
    expect(
      (await store.listAudits()).filter(
        (entry) => entry.action === "attribution.rejected-by-operator",
      ),
    ).toHaveLength(1);
    const lateGrants = (await store.listAudits()).filter(
      (entry) => entry.action === "benefit.grant-superseded",
    );
    expect(lateGrants).toHaveLength(1);
    expect(lateGrants[0]).toMatchObject({
      targetKind: "benefit",
      targetId: `${attributionId}:referrer`,
      idempotencyKey: `referral-benefit:${attributionId}:referrer`,
      reason: "late grant late-grant after attribution rejected",
    });
  });

  it("keeps unknown outcomes locked until an explicit operator decision", async () => {
    const { fulfillment, calls } = port();
    const { restart, store, attributionId, referrer } = await setup(fulfillment);
    await store.transact((tx) =>
      tx.compareAndSetBenefitIntent(referrer.id, ["granting"], { status: "unknown" }, now),
    );
    expect((await restart().reconcileBenefits({ attributionId })).state).toBe("indeterminate");
    expect(calls).not.toContain(referrer.idempotencyKey);
    expect(await store.readBudgetReserved("program", 1)).toBe("10");
    await restart().resolveIndeterminateBenefits({
      attributionId,
      decision: "rejected",
      actorId: "operator",
      reason: "verified absent",
    });
    expect(await store.readBudgetReserved("program", 1)).toBe("0");
    expect((await restart().reconcileBenefits({ attributionId })).state).toBe("rejected");
  });
});
