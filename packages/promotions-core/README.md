# @croco/promotions-core

Code-registered promotional offers with controlled eligibility, stacking, and
budget. Register each policy with `registerOfferPolicy({ id, version,
benefitCycleId, benefit, eligibility, startsAt, endsAt, perSubjectLimit,
budget, ... })`; limits are mandatory and unlimited is never implied.

`OfferService` exposes `evaluateEligibility`, `quoteOffer`, `reserveClaim`,
`fulfillClaim`, and `reconcileClaim`. Eligibility is checked at exposure and
rechecked server-side at acceptance, so a customer who lost eligibility after
exposure is rejected. Quotes pin the benefit snapshot, amounts, currency, and
policy version; later revisions never rewrite confirmed claims.

After the policy window and eligibility checks pass, reusing a quote ID with
identical terms returns the stored terms and the original expiry. Reusing the
ID for a different subject, policy version, benefit, amount, or lifetime raises
`OfferQuoteConflictProblem`. Use a new quote ID to request a fresh quote.
Custom stores must preserve the first quote for each ID and return that quote
on a subsequent read in the same transaction.

Budgets lock per claim reservation against the policy version total, with face
value and actual cost tracked separately. The same logical claim key replays
the same receipt while a different payload under the same key conflicts.
Per-subject limits count by policy family and explicit benefit cycle id, so a
revision alone never resets them. Non-stackable claims in one stacking group
conflict.

Trial credits fulfill through `FirstPartyCreditGrantAdapter` into the existing
credit ledger with a deterministic idempotency key: retries after response
loss confirm the original grant instead of paying twice. Grants whose outcome
stays unclear become `indeterminate` with their budget locked until
`reconcileClaim` observes the grant or an operator resolves the claim.

To resume pending claims after a restart, call `recoverPendingClaims({ limit })`
and pass the last claim as `after` on the next call. Continue until the page is
empty, even when claims on earlier pages remain indeterminate. Each page reads
the current pending states. Start a later sweep without `after` to revisit
claims that still need recovery. Custom stores can implement
`PromotionStore.listClaimsPage` to support continuation. A store without that
method can still return the first batch through `listClaims`, and a request with
`after` raises `OfferRecoveryPagingUnsupportedProblem`.

Use `expireOverdueClaims({ now, limit })` to release the budget held by overdue
reservations. The in-memory and PostgreSQL stores apply `limit` after filtering
for reserved claims whose quotes expire at or before `now`. Repeat the sweep to
process additional overdue claims. Custom stores can implement
`PromotionTx.listOverdueReservedClaims` for the same behavior. Older stores
still inspect the first `limit` reservations, where a live quote can occupy
a batch slot.

Fulfillment admits a reserved claim only before its quote expires. At or after
expiry, it returns an `expired` claim and releases the budget in the same
transaction as the expiry audit, even when the expiry sweep has not run.
Discount entitlements use the same admission boundary. Already `fulfilling`,
`indeterminate`, and `fulfilled` claims retain their recovery or receipt replay
behavior after quote expiry. A claim already expired by the sweep retains the
existing state-conflict response from `fulfillClaim`.
Discount quotes are pure `Money` math via `quoteDiscount`; providers without
an implemented discount feature report `supported: false` and refuse
reservation instead of pretending the discount exists.

Use `@croco/promotions-drizzle` for PostgreSQL persistence.
`examples/promotion-offers` demonstrates the complete path.
