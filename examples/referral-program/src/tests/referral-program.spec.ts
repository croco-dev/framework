import { describe, expect, it } from "vitest";
import {
  createReferralConsoleActions,
  createReferralConsoleAttributionView,
} from "@croco/admin-core";
import { InMemoryReferralStore, ReferralService } from "@croco/referral-core";
import { hashReferralToken } from "@croco/referral-core/link-token";
import { runReferralProgram } from "../server";

describe("referral program example", () => {
  it("drives clicks, claim, qualify, fulfill, cancel, and return with console evidence", async () => {
    const result = await runReferralProgram();
    expect(result.funnel.clicks).toBe(3);
    expect(result.funnel.qualified).toBe(1);
    expect(result.console).toContain("referral-welcome");
    expect(result.console).toContain("budget");
    expect(result.consoleBeforeReturn).toContain('data-action="return-benefit"');
    expect(result.console).not.toContain('data-action="return-benefit"');
    expect(result.card).toContain("shop.example/referrals/claim");
    expect(result.card).toContain("qualified");
  });

  it("offers a return when only one side of a partially fulfilled attribution was paid", async () => {
    const now = new Date("2026-01-15T00:00:00Z");
    const scope = { appId: "shop", environment: "test", tenantId: "tenant-a" };
    const referrer = { ...scope, kind: "customer", id: "referrer" };
    const recipient = { ...referrer, id: "recipient" };
    const service = new ReferralService({
      store: new InMemoryReferralStore(),
      tokens: { generateToken: () => "share-token", hashToken: hashReferralToken },
      novelty: () => ({ novelty: "new", reason: "signup" }),
      qualification: () => ({
        qualified: true,
        sourceEventId: "purchase-1",
        qualifyingAction: "purchase",
        eligibleReason: "paid",
      }),
      fulfillment: {
        fulfill: async ({ intent }) =>
          intent.side === "referrer"
            ? { outcome: "granted", grantRef: "referrer-grant" }
            : { outcome: "failed", reason: "recipient credit rejected" },
        check: async () => null,
        reverse: async () => ({ returnRef: "reversed-referrer-grant" }),
      },
      clock: () => now,
    });
    const { program } = await service.registerProgram({
      id: "welcome",
      version: 1,
      benefitCycleId: "cycle-1",
      conversionWindowMs: 86400000,
      qualifyingAction: "purchase",
      referrerBenefit: { kind: "trial-credits", creditAmount: "7" },
      recipientBenefit: { kind: "trial-credits", creditAmount: "3" },
      startsAt: new Date("2026-01-01T00:00:00Z"),
      endsAt: new Date("2026-12-31T00:00:00Z"),
      perSubjectLimit: 1,
      budgetTotal: "100",
      budgetPerAttribution: "10",
      actorId: "operator",
      reason: "launch",
      idempotencyKey: "register",
    });
    const { token } = await service.createReferralLink({ programId: program.id, referrer });
    const { attribution } = await service.claimAttribution({ token, recipient });
    await service.qualifyAttribution({ attributionId: attribution.id, recipient });
    const partial = await service.fulfillBenefits({ attributionId: attribution.id });
    expect(partial.state).toBe("benefits-partial");
    const permissions = ["referrals:read", "referrals:resolve"];
    const available = await service.hasReturnableBenefit(partial.id);
    const actions = createReferralConsoleActions(
      {
        scope,
        generatedAt: now,
        programs: [],
        links: [],
        attributions: [createReferralConsoleAttributionView(partial, permissions, available)],
        funnel: await service.funnelCounts({ programId: program.id }),
        nextShareCycle: "cycle-2",
      },
      permissions,
    );
    expect(actions.find(({ kind }) => kind === "return-benefit")).toMatchObject({
      targetId: partial.id,
      allowed: true,
    });
  });
});
