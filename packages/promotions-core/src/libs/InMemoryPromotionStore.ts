import { addOfferAmounts, compareOfferAmounts, subtractOfferAmounts } from "./amounts";
import { ZERO_OFFER_AMOUNT } from "./amounts";
import {
  InvalidOfferPolicyProblem,
  OfferBudgetExhaustedProblem,
  OfferClaimNotFoundProblem,
  OfferClaimStateConflictProblem,
  OfferDuplicateClaimProblem,
  OfferPolicyConflictProblem,
  OfferPolicyNotFoundProblem,
} from "./problems";
import type { PromotionStore, PromotionTx } from "./PromotionStore";
import type {
  ListClaimsFilter,
  ListClaimsPageFilter,
  OfferAuditEntry,
  OfferClaim,
  OfferClaimState,
  OfferQuote,
  OfferSubject,
  RegisteredOfferPolicy,
} from "./types";

function cloneDate(value: Date): Date {
  return new Date(value.getTime());
}

function cloneSubject(subject: OfferSubject): OfferSubject {
  return { ...subject };
}

function cloneUnknown<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneUnknown) as unknown as T;
  if (value instanceof Date) return cloneDate(value) as unknown as T;
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = cloneUnknown(entry);
    }
    return result as T;
  }
  return value;
}

function clonePolicy(policy: RegisteredOfferPolicy): RegisteredOfferPolicy {
  return {
    ...policy,
    benefit: cloneUnknown(policy.benefit),
    eligibility: {
      ...policy.eligibility,
      allowedSubjectKinds: policy.eligibility.allowedSubjectKinds
        ? [...policy.eligibility.allowedSubjectKinds]
        : undefined,
      allowedSubjectIds: policy.eligibility.allowedSubjectIds
        ? [...policy.eligibility.allowedSubjectIds]
        : undefined,
      deniedSubjectIds: policy.eligibility.deniedSubjectIds
        ? [...policy.eligibility.deniedSubjectIds]
        : undefined,
    },
    budget: { ...policy.budget },
    startsAt: cloneDate(policy.startsAt),
    endsAt: cloneDate(policy.endsAt),
    registeredAt: cloneDate(policy.registeredAt),
  };
}

function cloneQuote(quote: OfferQuote): OfferQuote {
  return {
    ...quote,
    subject: cloneSubject(quote.subject),
    benefit: cloneUnknown(quote.benefit),
    expiresAt: cloneDate(quote.expiresAt),
    quotedAt: cloneDate(quote.quotedAt),
  };
}

function cloneClaim(claim: OfferClaim): OfferClaim {
  return {
    ...claim,
    subject: cloneSubject(claim.subject),
    benefit: cloneUnknown(claim.benefit),
    budgetReservation: { ...claim.budgetReservation },
    createdAt: cloneDate(claim.createdAt),
    updatedAt: cloneDate(claim.updatedAt),
  };
}

import { stablePromotionFingerprint } from "./PromotionStore";

function matchesSubject(candidate: OfferSubject, filter: OfferSubject): boolean {
  return (
    candidate.appId === filter.appId &&
    candidate.environment === filter.environment &&
    candidate.tenantId === filter.tenantId &&
    candidate.kind === filter.kind &&
    candidate.id === filter.id
  );
}

function validateClaimListLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new InvalidOfferPolicyProblem("list limit must be an integer between 1 and 1000");
  }
}

function compareClaimPosition(
  left: Pick<OfferClaim, "createdAt" | "id">,
  right: Pick<OfferClaim, "createdAt" | "id">,
): number {
  const timeOrder = left.createdAt.getTime() - right.createdAt.getTime();
  if (timeOrder !== 0) return timeOrder;
  const rightCharacters = right.id[Symbol.iterator]();
  for (const character of left.id) {
    const other = rightCharacters.next();
    if (other.done) return 1;
    const order = (character.codePointAt(0) ?? 0) - (other.value.codePointAt(0) ?? 0);
    if (order !== 0) return order;
  }
  return rightCharacters.next().done ? 0 : -1;
}

type PolicyRecord = {
  policy: RegisteredOfferPolicy;
  fingerprint: string;
  reserved: string;
};

/**
 * Single-process store with serialized, isolated transactions. Each callback
 * works on a deep snapshot; only a successful callback publishes its state.
 * Reads on the store see committed state while the callback is running.
 */
export class InMemoryPromotionStore implements PromotionStore, PromotionTx {
  private state = {
    policies: new Map<string, PolicyRecord>(),
    quotes: new Map<string, OfferQuote>(),
    claims: new Map<string, OfferClaim>(),
    claimsByLogicalKey: new Map<string, { claimId: string; fingerprint: string }>(),
    audits: [] as OfferAuditEntry[],
  };
  private queue: Promise<unknown> = Promise.resolve();

  private copyState() {
    return {
      policies: new Map(
        [...this.state.policies].map(([key, record]) => [
          key,
          {
            ...record,
            policy: clonePolicy(record.policy),
          },
        ]),
      ),
      quotes: new Map([...this.state.quotes].map(([key, quote]) => [key, cloneQuote(quote)])),
      claims: new Map([...this.state.claims].map(([key, claim]) => [key, cloneClaim(claim)])),
      claimsByLogicalKey: new Map(
        [...this.state.claimsByLogicalKey].map(([key, entry]) => [key, { ...entry }]),
      ),
      audits: this.state.audits.map((entry) => ({
        ...entry,
        recordedAt: cloneDate(entry.recordedAt),
      })),
    };
  }

  private static policyKey(policyId: string, version: number): string {
    return `${policyId}@${version}`;
  }

  async transact<T>(work: (tx: PromotionTx) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const staged = new InMemoryPromotionStore();
      staged.state = this.copyState();
      const result = await work(staged);
      // Copy again so a retained transaction handle cannot mutate committed state.
      this.state = staged.copyState();
      return result;
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async getPolicy(policyId: string, version: number): Promise<RegisteredOfferPolicy | null> {
    const record = this.state.policies.get(InMemoryPromotionStore.policyKey(policyId, version));
    return record ? clonePolicy(record.policy) : null;
  }

  async latestPolicyVersion(policyId: string): Promise<number | null> {
    let latest: number | null = null;
    for (const record of this.state.policies.values()) {
      if (record.policy.id === policyId && (latest === null || record.policy.version > latest)) {
        latest = record.policy.version;
      }
    }
    return latest;
  }

  async savePolicy(policy: RegisteredOfferPolicy): Promise<{ readonly created: boolean }> {
    const key = InMemoryPromotionStore.policyKey(policy.id, policy.version);
    const fingerprint = stablePromotionFingerprint(policy);
    const existing = this.state.policies.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new OfferPolicyConflictProblem(policy.id, policy.version);
      }
      return { created: false };
    }
    this.state.policies.set(key, {
      policy: clonePolicy(policy),
      fingerprint,
      reserved: ZERO_OFFER_AMOUNT,
    });
    return { created: true };
  }

  async getQuote(quoteId: string): Promise<OfferQuote | null> {
    const quote = this.state.quotes.get(quoteId);
    return quote ? cloneQuote(quote) : null;
  }

  async saveQuote(quote: OfferQuote): Promise<void> {
    if (!this.state.quotes.has(quote.id)) {
      this.state.quotes.set(quote.id, cloneQuote(quote));
    }
  }

  async getClaim(claimId: string): Promise<OfferClaim | null> {
    const claim = this.state.claims.get(claimId);
    return claim ? cloneClaim(claim) : null;
  }

  async getClaimByLogicalKey(logicalKey: string): Promise<OfferClaim | null> {
    const entry = this.state.claimsByLogicalKey.get(logicalKey);
    if (!entry) return null;
    return this.getClaim(entry.claimId);
  }

  async saveClaim(
    claim: OfferClaim,
    fingerprint: string,
  ): Promise<{ readonly created: boolean; readonly claim: OfferClaim }> {
    const existing = this.state.claimsByLogicalKey.get(claim.logicalKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new OfferDuplicateClaimProblem(claim.logicalKey);
      }
      const stored = this.state.claims.get(existing.claimId);
      if (!stored) throw new OfferDuplicateClaimProblem(claim.logicalKey);
      return { created: false, claim: cloneClaim(stored) };
    }
    if (this.state.claims.has(claim.id)) {
      throw new OfferDuplicateClaimProblem(claim.logicalKey);
    }
    if (!(claim.createdAt instanceof Date) || !Number.isFinite(claim.createdAt.getTime())) {
      throw new InvalidOfferPolicyProblem("claim.createdAt must be a valid date");
    }
    this.state.claims.set(claim.id, cloneClaim(claim));
    this.state.claimsByLogicalKey.set(claim.logicalKey, { claimId: claim.id, fingerprint });
    return { created: true, claim: cloneClaim(claim) };
  }

  async compareAndSetClaimState(
    claimId: string,
    expected: readonly OfferClaimState[],
    next: OfferClaimState,
    patch: { readonly grantRef?: string } = {},
    now: Date = new Date(),
  ): Promise<OfferClaim> {
    const stored = this.state.claims.get(claimId);
    if (!stored) throw new OfferClaimNotFoundProblem(claimId);
    if (!expected.includes(stored.state)) {
      throw new OfferClaimStateConflictProblem(
        claimId,
        stored.state,
        `expected one of ${expected.join(", ")} to move to '${next}'`,
      );
    }
    const updated: OfferClaim = {
      ...cloneClaim(stored),
      state: next,
      grantRef: patch.grantRef ?? stored.grantRef,
      updatedAt: new Date(now.getTime()),
    };
    this.state.claims.set(claimId, updated);
    return cloneClaim(updated);
  }

  async addBudgetReservation(policyId: string, version: number, amount: string): Promise<void> {
    const record = this.state.policies.get(InMemoryPromotionStore.policyKey(policyId, version));
    if (!record) throw new OfferPolicyNotFoundProblem(policyId, version);
    const next = addOfferAmounts(record.reserved, amount);
    if (compareOfferAmounts(next, record.policy.budget.total) > 0) {
      throw new OfferBudgetExhaustedProblem(policyId, version);
    }
    record.reserved = next;
  }

  async releaseBudgetReservation(policyId: string, version: number, amount: string): Promise<void> {
    const record = this.state.policies.get(InMemoryPromotionStore.policyKey(policyId, version));
    if (!record) throw new OfferPolicyNotFoundProblem(policyId, version);
    record.reserved =
      compareOfferAmounts(amount, record.reserved) >= 0
        ? ZERO_OFFER_AMOUNT
        : subtractOfferAmounts(record.reserved, amount);
  }

  async readBudgetReserved(policyId: string, version: number): Promise<string> {
    const record = this.state.policies.get(InMemoryPromotionStore.policyKey(policyId, version));
    if (!record) throw new OfferPolicyNotFoundProblem(policyId, version);
    return record.reserved;
  }

  async countSubjectClaims(
    familyId: string,
    benefitCycleId: string,
    subject: OfferSubject,
    states: readonly OfferClaimState[],
  ): Promise<number> {
    let count = 0;
    for (const claim of this.state.claims.values()) {
      if (
        claim.familyId === familyId &&
        claim.benefitCycleId === benefitCycleId &&
        matchesSubject(claim.subject, subject) &&
        states.includes(claim.state)
      ) {
        count += 1;
      }
    }
    return count;
  }

  async listClaims(filter: ListClaimsFilter): Promise<readonly OfferClaim[]> {
    return this.selectClaims(filter);
  }

  async listOverdueReservedClaims(cutoff: Date, limit: number): Promise<readonly OfferClaim[]> {
    validateClaimListLimit(limit);
    const claims: OfferClaim[] = [];
    const cutoffTime = cutoff.getTime();
    for (const claim of this.state.claims.values()) {
      if (claim.state !== "reserved") continue;
      const quote = this.state.quotes.get(claim.quoteId);
      if (quote && quote.expiresAt.getTime() <= cutoffTime) {
        claims.push(cloneClaim(claim));
        if (claims.length === limit) break;
      }
    }
    return claims;
  }

  async listClaimsPage(filter: ListClaimsPageFilter): Promise<readonly OfferClaim[]> {
    const { after } = filter;
    if (after !== undefined) {
      if (typeof after?.id !== "string") {
        throw new InvalidOfferPolicyProblem("after.id must be a string");
      }
      if (!(after.createdAt instanceof Date) || !Number.isFinite(after.createdAt.getTime())) {
        throw new InvalidOfferPolicyProblem("after.createdAt must be a valid date");
      }
    }
    return this.selectClaims(filter, filter);
  }

  private selectClaims(
    filter: ListClaimsFilter,
    page?: Pick<ListClaimsPageFilter, "after">,
  ): readonly OfferClaim[] {
    const limit = filter.limit ?? 100;
    validateClaimListLimit(limit);
    const result: OfferClaim[] = [];
    const after = page?.after;
    for (const claim of this.state.claims.values()) {
      if (filter.subject !== undefined && !matchesSubject(claim.subject, filter.subject)) continue;
      if (filter.familyId !== undefined && claim.familyId !== filter.familyId) continue;
      if (filter.benefitCycleId !== undefined && claim.benefitCycleId !== filter.benefitCycleId) {
        continue;
      }
      if (filter.stackingGroup !== undefined && claim.stackingGroup !== filter.stackingGroup) {
        continue;
      }
      if (filter.states !== undefined && !filter.states.includes(claim.state)) continue;
      if (after && compareClaimPosition(claim, after) <= 0) continue;
      result.push(claim);
      if (!page && result.length >= limit) break;
    }
    if (page) result.sort(compareClaimPosition);
    return result.slice(0, limit).map(cloneClaim);
  }

  async recordAudit(entry: OfferAuditEntry): Promise<void> {
    this.state.audits.push({ ...entry, recordedAt: new Date(entry.recordedAt.getTime()) });
  }

  /** Test and console support: read-only audit trail in insertion order. */
  async listAudits(): Promise<readonly OfferAuditEntry[]> {
    return this.state.audits.map((entry) => ({
      ...entry,
      recordedAt: new Date(entry.recordedAt.getTime()),
    }));
  }
}
