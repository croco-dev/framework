# @croco/admin-react

Provider-neutral React contracts and primitives for SaaS billing, entitlement,
tenant switching, impersonation, and permission inspection administration.
Also includes contract-aware admin resource tables.

## Assigned net outcomes

`NetOutcomePanel` renders the server-owned report from `@croco/admin-core`. Operators can refresh effective/known cutoffs and a revision, compare currency-specific totals and assigned denominators, and inspect at most 20 masked event records per page. Loading, empty, denied, failed and partial reports have distinct states; partial comparisons stay unavailable. The host supplies server-backed refresh and drilldown callbacks. The panel does not calculate money, infer assignments or establish causal uplift.

## Product event catalog

`EventCatalogPanel` loads the scoped catalog through the `@croco/admin-core` source, shows the
declared event description, occurrence, owner, versions, property meanings, schema, and diagnostic
codes, and runs the same server-side validator from its payload form. Validation is explicitly
unsent, so operator test input does not enter product analytics. The panel pages event choices in
groups of 20 and keeps loading, empty, partial, permission denied, unsupported, source failure,
unobserved, observed-zero, and unknown receipt-time states distinct. Requests declare either app or
tenant scope; app scope uses separate app-level permissions. The host must provide a server-backed
`EventCatalogSource` and authenticate the principal and resolve scoped permissions on the server;
browser props alone are not authorization evidence. Keep the `source` object stable across renders
(for example, create it outside the component or with `useMemo`). Replacing the source is treated as
a new catalog request and resets the panel's selection and validation state.

## Monetization plan releases

`PlanReleaseConsole` renders the React-independent `PlanReleaseConsoleState` contract for editing,
validating, reviewing, scheduling, and publishing immutable billing plan versions. The editor renders
only code-declared fields and catalog options, so browser operators cannot invent meter, entitlement,
pricing-component, or provider-binding keys.

```tsx
import { PlanReleaseConsole } from "@croco/admin-react";

export function PlanReleaseOperations() {
  return (
    <PlanReleaseConsole
      state={state}
      command={{
        actorId: operator.id,
        reason,
        idempotencyKey,
        scheduledFor,
      }}
      onEdit={(request) => updateDraft(request)}
      onAction={(action, request) => executeReleaseAction(action, request)}
      onRequestConfirmation={(action) => confirmDestructiveAction(action)}
    />
  );
}
```

Semantic review groups price, seat, usage, entitlement, trial, provider, and effective-time changes
without exposing raw JSON. Blocking diagnostics use alert semantics and remain separate from warnings;
credential-free structural checks remain separate from remote-provider preflight. Impact items identify
facts versus estimates for new subscriptions, grandfathered subscriptions, and selected cohorts.

Publish and schedule actions require a current reviewed draft revision, explicit permission, actor,
reason, and idempotency key. A draft mutation invalidates the earlier review. Stale conflicts preserve
the local draft alongside the latest server snapshot, provider/repository failures remain typed Problems,
and successful publication renders an immutable receipt with audit and validation evidence.

## Tenant credit operations

`CreditOperationsConsole` renders the React-independent `CreditOperationsState`
from `@croco/admin-core`. The balance summary is bound to one ledger position and
keeps available, reserved, consumed, expired, and expiring-soon credits separate.
Grant lots, reservations, transactions, allocation evidence, related consumption
and refund links, actor, correlation, meter, and permission-safe references remain
inspectable without exposing a mutable balance editor.

```tsx
import { loadCreditOperations } from "@croco/admin-core";
import { CreditOperationsConsole } from "@croco/admin-react";

const state = await loadCreditOperations({
  tenantId: "tenant-1",
  source: creditOperationsSource,
  grantedPermissions: ["credits:read", "credits:write", "credits:refund"],
});

export function TenantCredits() {
  return (
    <CreditOperationsConsole
      state={state}
      onAction={(action) => openAuditedCreditConfirmation(action)}
      onRefresh={() => refreshCreditLedger()}
    />
  );
}
```

Grant, refund, release, and compensating adjustment requests require explicit
permission, actor, reason, idempotency key, semantic reference, and expected
ledger position. Refund and release actions exist only when the source declares
the underlying consumption or reservation eligible. Duplicate-conflict,
stale-position, committed-event-publication, and other possible Problems remain
declared on the action. Sensitive references resolve to visible, masked, or
denied values according to field permission evidence. Loading, empty, partial
history, permission-denied, stale, and provider/store failure states are distinct.
`createCreditOperationsTenantExtension()` mounts the same state through the
`credits/tenant-operations` Tenant 360 extension contract.

## Lifecycle automation operations

`LifecycleAutomationConsole` renders React-independent operation state derived
from `@croco/lifecycle-core` and recovery evidence from `@croco/admin-ops`.
Rules expose exact versions, executable and descriptor fingerprints, semantic
descriptor diffs, unavailable code registrations, and audited
activate/pause/resume/supersede controls. Every write requires permission,
actor, reason, idempotency key, optimistic revision, and the reviewed descriptor
fingerprint; stale intent fails before mutation.

```tsx
import {
  createLifecycleAutomationSource,
  LifecycleAutomationConsole,
  loadLifecycleAutomationConsole,
} from "@croco/admin-react";

const source = createLifecycleAutomationSource({
  registry,
  evaluator,
  runStore,
  fixtures: [
    {
      id: "at-risk-tenant",
      label: "Stored redacted at-risk tenant",
      resolve: () => loadServerValidatedContextFixture(),
    },
  ],
  listRecoveryItems: () => retryConsole.list({ includeSucceeded: true }),
});

const state = await loadLifecycleAutomationConsole({
  source,
  grantedPermissions: ["lifecycle:read", "lifecycle:write", "lifecycle:dry-run"],
});

export function LifecycleOperations() {
  return (
    <LifecycleAutomationConsole
      state={state}
      onRuleAction={(action) => openAuditedConfirmation(action)}
      onDryRunFixture={(fixtureId) => requestDryRun(fixtureId)}
      onRecoverRun={(run) => openAdminOpsRecovery(run)}
    />
  );
}
```

Dry-run fixtures expose only labels to the browser. The source resolves stored
contexts server-side and returns `LifecycleDryRunEvidence`, which contains safe
signal identity, boolean condition evidence, declared actions, suppression, and
Problem codes rather than arbitrary context values. Pasted contexts remain
disabled unless a server-side `parsePastedContext` schema validator is supplied.
Run history distinguishes completed, failed action, not matched, cooldown
suppression, and other suppressed outcomes. Recovery buttons appear only when
an `admin-ops` recovery action explicitly declares retry or replay safe.

## Tenant 360 workspace

`TenantBusinessWorkspace` renders the React-independent snapshot from
`@croco/admin-core`. Source cards fail independently and distinguish loading,
empty, stale, permission-denied, unavailable, and domain Problem states. The
controlled tabs, refresh controls, landmarks, summary links, and action launcher
remain host-composable.

```tsx
import { loadTenantWorkspace } from "@croco/admin-core";
import { TenantBusinessWorkspace } from "@croco/admin-react";

const state = await loadTenantWorkspace({
  tenantId: "tenant-1",
  sources: [identitySource, billingSource, usageSource, engagementExtensionSource],
  grantedPermissions: ["tenant:read", "billing:read", "usage:read"],
  actions: [refreshEntitlementsAction],
});

export function Tenant360() {
  return (
    <TenantBusinessWorkspace
      state={state}
      onRefreshSource={(sourceId) => refreshSource(sourceId)}
      onAction={(request) => confirmAction(request)}
      renderExtension={(extension) =>
        extension.contractId === "engagement/customer-360" ? (
          <EngagementCustomer360 state={extension.state} />
        ) : null
      }
    />
  );
}
```

Write controls appear only from an explicit `AdminAction` plus an evaluated
permission result. Action requests preserve required reason/idempotency input,
possible Problems, and recovery state. Provider state marked read-only is never
presented as editable.

## Outbound webhook reliability

`WebhookReliabilityConsole` renders `WebhookOperationsState` from `@croco/admin-core`. It distinguishes
loading, empty, permission-denied, store/transport Problem, one-time secret creation, and ready
states. Ready views separate endpoints, logical events, endpoint deliveries, and partial attempt
history, including response status, duration, retry classification, next retry, correlation id, and
redacted response excerpts.

Replay controls are rendered from core-derived action eligibility and remain disabled for pending,
retrying, or accepted deliveries. Pausing explicitly says that already accepted work is not canceled.
Secret rotation shows active/previous version and grace expiry without rendering secret values in
tables or diagnostics.

```tsx
import { WebhookReliabilityConsole } from "@croco/admin-react";

export function WebhookOperations() {
  return (
    <WebhookReliabilityConsole
      state={state}
      filter={{ tenantId: state.tenantId, states: ["dead", "acceptance-unknown"] }}
      onAction={(action) => openAuditedConfirmation(action)}
    />
  );
}
```

## Customer 360 and engagement operations

`EngagementOperationsConsole` renders `EngagementOperationsState` from `@croco/admin-core`. It provides
an operational console for Customer 360, message previews, audiences and campaigns, and delivery dispatches:

- **Customer 360 (`Customer360CommunicationPanel`)**: renders recipient endpoints, topic preferences, active suppressions, recent dispatches, delivery events, and audience memberships. Email addresses are masked unless `engagement:pii:read` is granted; push notification tokens are strictly masked via `maskPushToken` and never displayed in full under any permission.
- **Message operations (`MessageOperationsPanel`)**: lists registered message descriptors, renders email previews in an isolated sandboxed preview container and push previews in a device-neutral container, and supports audited test sends.
- **Audiences and campaigns (`AudienceCampaignOperationsPanel`)**: requests bounded audience estimates and samples (preventing accidental materialization of the entire audience in the browser). A campaign cannot start before a complete immutable snapshot exists. Campaign progress reports queued, suppressed, failed, skipped, and completed counts; cancellation clearly explains that accepted notifications with downstream providers are not recalled.
- **Delivery operations (`DeliveryOperationsPanel`)**: filters dispatches by tenant, recipient, message, campaign, channel, and status. Provider acceptance is distinguished from downstream delivery event outcomes, and retry controls appear only for explicitly safe outcomes (`status === 'failed' && retryable === true`).

```tsx
import { EngagementOperationsConsole } from "@croco/admin-react";

export function EngagementOperations() {
  return (
    <EngagementOperationsConsole
      state={state}
      onSelectRecipient={(recipientId) => loadRecipient360(recipientId)}
      onPreviewMessage={(req) => generatePreview(req)}
      onTestSend={(req) => sendTestMessage(req)}
      onRunCampaign={(req) => startBroadcast(req)}
      onCancelCampaign={(req) => cancelCampaign(req)}
      onRetryDispatch={(req) => retryFailedDispatch(req)}
    />
  );
}
```

## Install

```bash
pnpm add @croco/admin-react
```

## Usage

```tsx
import {
  BillingEntitlementAdminPanel,
  createInMemoryBillingEntitlementAdminPanelState,
  createInMemoryTenantImpersonationConsoleState,
  TenantImpersonationConsole,
} from "@croco/admin-react";

const state = createInMemoryBillingEntitlementAdminPanelState({
  tenantId: "tenant-1",
  requiredPermissions: ["billing:read"],
  grantedPermissions: ["billing:read"],
  plan,
  account,
  subscription,
  entitlementChecks,
  usageMeters,
  provider: { providerName: "polar" },
  actions: [
    {
      id: "adjust-plan",
      label: "Adjust plan",
      source: "croco",
      mutability: "editable",
      permissions: ["billing:write"],
      audit: {
        eventName: "billing.admin.plan_adjusted",
        subjectType: "tenant",
        subjectId: "tenant-1",
      },
      possibleProblems: [{ code: "billing/subscription-not-found", source: "billing" }],
    },
  ],
});

export function TenantBillingPanel() {
  return <BillingEntitlementAdminPanel state={state} />;
}
```

```tsx
const tenantConsoleState = createInMemoryTenantImpersonationConsoleState({
  tenant: {
    id: "tenant-1",
    slug: "acme",
    name: "Acme",
    status: "active",
  },
  tenants: [
    { tenant: { id: "tenant-1", slug: "acme", name: "Acme", status: "active" } },
    {
      tenant: { id: "tenant-2", slug: "globex", name: "Globex", status: "trial" },
      switchAction: {
        id: "switch-tenant-2",
        label: "Switch to Globex",
        source: "croco",
        mutability: "editable",
        permissions: ["tenant:switch"],
        audit: {
          eventName: "tenant.admin.switched",
          subjectType: "tenant",
          subjectId: "tenant-2",
        },
        possibleProblems: [{ code: "tenant/required", source: "tenant" }],
      },
    },
  ],
  requiredPermissions: ["tenant:read"],
  grantedPermissions: ["tenant:read", "tenant:switch", "impersonation:stop"],
  permissions: [
    { permission: "tenant:read", state: "allowed" },
    { permission: "impersonation:start", state: "denied" },
  ],
  impersonation: {
    kind: "active",
    session,
    impersonator: { userId: "admin-1", label: "Ops Admin" },
    target: { userId: "user-1", label: "Customer User" },
    exitAction: {
      id: "exit-impersonation",
      label: "Exit impersonation",
      source: "croco",
      mutability: "editable",
      permissions: ["impersonation:stop"],
      audit: {
        eventName: "impersonation.admin.exited",
        subjectType: "impersonation-session",
        subjectId: session.sessionId,
      },
      possibleProblems: [{ code: "IMPERSONATION_SESSION_NOT_FOUND", source: "impersonation" }],
    },
  },
});

export function TenantAdminConsole() {
  return <TenantImpersonationConsole state={tenantConsoleState} />;
}
```

```tsx
import {
  AdminDataTable,
  createAdminDataTableListResultFromOffsetPage,
  createAdminDataTableState,
} from "@croco/admin-react";

const usersResource = {
  id: "users",
  label: "Users",
  rowId: (user: { id: string }) => user.id,
  requiredPermissions: ["users:read"],
  columns: [
    { id: "email", header: "Email", field: "email", sortable: true, filterable: true },
    { id: "status", header: "Status", field: "status", sortable: true, filterable: true },
  ],
  list: {
    generatedClient: "admin.users.list",
    queryKey: ["admin", "users"],
  },
};

const tableState = createAdminDataTableState({
  resource: usersResource,
  grantedPermissions: ["users:read"],
  result: createAdminDataTableListResultFromOffsetPage(generatedUsersPage, {
    source: "generated-client",
  }),
});

export function UsersTable() {
  return <AdminDataTable state={tableState} />;
}
```

## Contract

- Croco plan, billing, entitlement, and quota state is represented separately from
  billing provider state.
- Provider state is read-only and provider failures render as `provider_failure`
  rather than an empty successful panel.
- Admin actions must declare permissions, audit metadata, mutability, source, and
  possible Problem codes.
- Permission failures render as `permission_denied` before editable actions are
  exposed.
- Tenant switching uses explicit tenant option and switch action contracts.
- Impersonation renders `inactive`, `active`, `expired`, and `unavailable`
  states separately; active and expired sessions require an audited exit action.
- Tenant isolation, provider, and permission inspection failures preserve Croco
  Problem details instead of rendering a normal success state.
- Data tables model resource columns, stable row ids, generated-client list
  metadata, pagination/search adapters, row actions, bulk actions, empty state,
  Problem state, and permission denial as explicit state.

## Admin forms

Generated admin resources can hand their backend input type to
`AdminFormContract<TValues, TResult>` and keep field metadata, submit lifecycle,
Problems, recovery actions, and audit metadata in one contract.

```tsx
import { AdminForm, type AdminFormContract, useAdminForm } from "@croco/admin-react";

type CreateUserInput = {
  readonly email: string;
  readonly role: "owner" | "viewer";
};

const createUserForm: AdminFormContract<CreateUserInput, { readonly id: string }> = {
  id: "admin.users.create",
  title: "Create user",
  intent: "create",
  initialValues: { email: "", role: "viewer" },
  fields: [
    { name: "email", label: "Email", inputType: "email", schemaPath: "CreateUserInput.email" },
    {
      name: "role",
      label: "Role",
      inputType: "select",
      schemaPath: "CreateUserInput.role",
      options: [
        { label: "Owner", value: "owner" },
        { label: "Viewer", value: "viewer" },
      ],
    },
  ],
  requiredPermissions: ["admin:user:write"],
  grantedPermissions: ["admin:user:write"],
  audit: {
    eventName: "admin.user.created",
    subjectType: "tenant",
    subjectId: "tenant-1",
  },
  async submit({ values }) {
    return {
      kind: "success",
      data: await createUser(values),
    };
  },
};

export function CreateUserForm() {
  const form = useAdminForm(createUserForm);

  return <AdminForm state={form.state} onFieldChange={form.setFieldValue} onSubmit={form.submit} />;
}
```

`useAdminForm` reads field labels, descriptions, and select options from the current contract on each render.
Refreshing those fields for the same form preserves edited values and lifecycle state; changing the form id
retains the existing reset behavior.

Numeric `AdminFormField` inputs emit `undefined` when cleared, including fields marked
`required: true`; an explicit `"0"` emits numeric `0`, and other nonempty values use numeric
conversion. Model editable numeric draft values as `number | undefined` (or an optional
numeric property), even when the submitted schema requires a number. Controlled re-renders
keep `undefined` visually empty. `required` enables native browser constraint validation;
`submitAdminForm` does not validate values itself. The application's submit handler must
validate required values for programmatic submissions and return `validation_failed` when
an empty value is not allowed.

Date inputs use a declared representation, rather than inferring it from the current value:

```typescript typecheck
import type { AdminFormFieldContract } from "@croco/admin-react";

type ScheduleDraft = { start: Date | undefined; day: string };
const dateFields = [
  { name: "start", label: "Start", inputType: "date", dateValueType: "date" },
  { name: "day", label: "Day", inputType: "date" },
] satisfies readonly AdminFormFieldContract<ScheduleDraft>[];
```

`dateValueType: "date"` displays the UTC calendar date of a valid `Date` and emits a
`Date` at UTC midnight after selection. Editing discards the original time of day;
this is a calendar-date editor, not a local-time or timestamp editor. Clearing emits
`undefined`, including required fields, so Date draft types must include `undefined`.
Invalid Date drafts display as empty. An initially empty draft still emits Date values
when a date is selected. String date fields default to `dateValueType: "string"` and
retain `YYYY-MM-DD` strings (or `""` when cleared). Type checking rejects ambiguous Date
date fields and mismatched representations. As with numeric fields, programmatic submit
handlers must validate required values; the native `required` constraint applies to browser
submissions.

`validation_failed` submit results render field errors beside their fields.
`domain_problem`, `permission_denied`, and `external_failure` render as global
Problems with explicit recovery actions, so custom visual components can reuse
the same state model without losing failure evidence.

## Metric Inspector

`MetricInspector` displays the verified result's definition identity, field and snapshot references, numerator and denominator, and separate quality axes. Pass the outcome returned by the application's registered metric read after authorization. Partial and stale outcomes retain authorized provenance, quality, and diagnostic codes while withholding raw result data. Denied and unavailable outcomes show only a recovery message.

## Policy release console

`PolicyReleaseConsole` is a controlled view for the `features-core` policy release service. It
renders registered text, number, boolean, UTC datetime, select, and JSON fields, validation diagnostics, semantic changes,
and impact evidence (`fact`, `estimate`, `insufficient-data`). It has explicit loading,
empty, partial, denied, error, and ready states; busy commands disable mutation controls. Native
labels, inputs, fieldsets, and buttons support keyboard navigation. JSON parse errors and error
diagnostics block commands; warnings remain visible without blocking review or publish. The
registered risk and independent-review requirement are displayed beside the review action.

Use authenticated `PolicyReleaseOperations` endpoints for `onSave`, `onReview`, `onPublish`,
and `onReload`. Resolve access on the server; client permission flags only control the view.
On a local edit, clear `reviewHash` immediately and save before reviewing again. Replace the
snapshot with each server result; preserve failed operations as an error state and use
`onReload` to recover server state. Generate a fresh idempotency key for each new command
and retain it when retrying that command. Set `effectiveAt` to an ISO 8601 UTC time to schedule
or leave it blank to publish now. The receipt is displayed only after the service succeeds.

JSON text and parse errors belong to the current policy, revision, and field. Changing the
policy or revision, leaving the ready state, or clicking Reload clears the local JSON draft.
Replacing a JSON field's `value` also resets its text and parse error, including a fresh object
with the same JSON content. For ordinary rerenders, retain the field's value identity. When
handling `onEdit`, pass the emitted value directly back as `field.value`; this preserves the
user's JSON formatting and caret while acknowledging the edit. A cloned value is treated as
an external replacement. For a reload whose primitive value is unchanged, use Reload or
transition through loading before passing the ready snapshot.

Map snapshot fields directly using `input`, `min`, `max`, and `options`; diagnostics retain
`code`, `path`, and `severity`. Pass only code-declared fields and redacted diff/diagnostic text. Never send a secret field's
raw value to a browser merely because its input uses `type="password"`. There are no
handler, class, URL, or JavaScript execution inputs, and no billing Plan types are required.

## Standalone contact policy console

`ContactPolicyConsole` renders code-permitted contact budget limits, quiet hours,
and topic priorities without a Journey, Cohort, or Policy Release dependency.
Pass an explicit `target`, `registration`, and `ContactPolicyConsoleState`, with
`onSave` and `onDryRun` callbacks connected to server `ContactPolicyOperations`.
The dry-run callback evaluates the selected subject's intended registered
message; it must use the send policy evaluator without reserving budget.

The console supports loading, empty, partial, denied, error and ready states,
native keyboard form controls, audit reason validation, read-only access, and
cross-campaign suppression reasons. The host refreshes state after successful
save and returns the current revision. `canWrite` controls presentation only;
server authorization remains required. Display history contains logical IDs and
policy decisions, never contact addresses or provider tokens. The UI explicitly
limits its guarantee to sends through the installed gate and priority within a
submitted batch.

## Experiment Console

Import `ExperimentConsole` from `@croco/admin-react/experiment-console`. Provide a public `ExperimentAdminSnapshot` from `ExperimentOperations` and authenticated server callbacks for preview, state commands, configuration, and reload. The Console shows registered variants, hypothesis/objective, assignment unit, allocation, eligibility, period, and state.

The console keeps the selected sample across list updates. If it disappears, the first remaining sample becomes the default. An empty list disables preview. Results from a removed sample are discarded.

To run the experiment and enrichment console browser tests, install the workspace dependencies from the repository root with `pnpm install --frozen-lockfile`. The tests use Playwright from `packages/docs`. Run `pnpm --dir packages/docs run playwright:install` to prepare Chromium, then `pnpm --filter @croco/admin-react test`.

Preview uses only server-owned sample identifiers. Start/resume, pause, stop, and new-revision configuration require a change reason. Failed commands retain their idempotency key when retried with the same payload; failures remain visible until the next operation or reload. A changed experiment scope or revision resets the editor. New revision fields live in a keyboard-accessible disclosure below the operating controls.

The component is a view, not an authorization boundary: the server must resolve the actor, app/environment/tenant, and subject ownership and must never trust client-provided variants, handlers, or receipts. The local executable example is `examples/experiment-runtime`.

## Growth analysis

`GrowthAnalysisPanel` accepts `propose(question, signal)` and `execute(plan, signal)` server callbacks. It displays explicit plan choices before execution, supports rejection/cancellation, and renders actual aggregate facts with the definition, period, population, numerator/denominator, and source references. Missing, stale, partial, denied, unsupported, truncated, and error states remain explicit. Vendor SDKs and query execution stay on the server. The [growth-analysis example](../../examples/growth-analysis/README.md) connects the panel to the actual common runner.

## Journey console

`JourneyConsole` renders an ordered journey form with wait duration, condition
branches and registered actions, sample dry-runs, and redacted episode evidence.
Its `state` explicitly represents loading, empty, denied, error or ready. Pass a
`scopeKey` that changes with the authenticated tenant/app/environment to reset the
editor and pending results on scope changes.

Bind `onDryRun(definition, sampleId)` and `onCommand(command)` to authenticated
`JourneyOperations` server endpoints. Client permissions only control affordances;
the server rechecks authority. Pause/resume/stop require an audit reason, carry the
shown revision and a fresh idempotency key, and display operation failure without
marking it successful. Dry-runs never publish the edited definition. The host owns
publication policy and production registration.

### Reminder operations

`ReminderOperationsPanel` shows canonical local and UTC next times and occurrence
outcomes from `ReminderOperationsSource`. `reminder.read` controls loading;
`reminder.cancel` exposes cancellation with actor, reason, idempotency key and
expected version. The server independently authorizes both operations. Operators
cannot enable or change owner schedules. Change `scopeKey` with authenticated
scope and decode server timestamps to `Date` values before returning source data.

## Customer Explorer

`CustomerExplorer` accepts a required scope, saved sample ID and `CustomerExplorerOperations` callbacks bound to an authorized server `CustomerExplorerService`. It reads the saved sample, navigates achievers and prior-step comparisons, and loads 50 events per source per page. Source completeness/truncation, anchor phase, observed time, gaps and session grouping remain visible. Subject progress is explicitly local to the current workspace session.

The workspace provides source/kind filters, explicit fact/hypothesis notes with event references, note edits using the expected revision, conflict reload/recovery and a downloadable typed observation definition. Unavailable references remain visible after originals are deleted. It has no raw-record download or link to an absent Cohort screen. Server permissions apply even when a user invokes callbacks outside the UI.

See the [standalone example](../../examples/customer-explorer/README.md) for PostgreSQL-backed callbacks. Loading, empty, partial, denied, error and ready states are exercised by the mounted browser regression in `src/tests/CustomerExplorer.mounted.ts`.

Run the committed browser regression with `node packages/admin-react/scripts/verify-customer-explorer-browser.mjs` from the repository root. It uses the repository's existing Playwright/tsup tooling and requires installed Chrome; its fixture stays outside published artifacts.

## Activation candidate explorer

`ActivationCandidateExplorer` consumes server-calculated ready/partial reports and explicit
loading, empty, denied and error states. It compares thresholds/windows, support, retention precision,
coverage, NOREDO, cohort exclusions and supported achievement times. Native controls allow keyboard
selection, support filtering, saving and export. Server callbacks receive the viewed report, and
returned saved evidence must match it. Loading/save/export failures retain a retry action;
results do not automatically name a best candidate or claim causation.

See [activation-candidates](../../examples/activation-candidates/README.md) for executable callbacks
backed by `ActivationCandidateOperations`, common file decoding and a real PostgreSQL smoke.

### Saved intent console

`SavedIntentConsole` edits display limits, retention days, and completion exclusion
for the code-declared resource types in its server-provided policy state. Its
`onSave` callback must call `SavedIntentOperations.updatePolicy`; supply the
verified operator identity on the server rather than trusting a client actor.
The console preserves the same idempotency key when retrying an unchanged failed
save and offers a reload action after a revision or provider failure.

Inspection targets are an authorized, masked server-provided list. `onInspect`
uses `SavedIntentOperations.inspect` and bounded pagination to display current
availability and exclusion reasons without cached source labels or links. Loading,
denied, and error states hide the policy editor. See `examples/saved-intents` for
the shared customer and operator flow.

## Targeting impact inspector

`TargetingImpactInspector` renders controlled loading, empty, denied, unavailable, error,
partial, and ready states. Its `onReplay(unknownPolicy)` callback must invoke the
server-owned `TargetingImpactOperations`. Callers must wire its optional `onExport`
callback to a server export operation that applies the same authorization and
aggregate projection as report reads; the component does not enforce these protections.

The comparison keeps historical populations, observed dispatch costs, temporal visit
categories, and crediting assumptions separate. Missing dispatch costs are unavailable
or partial; missing decision-time traits remain unknown. Omitted touchpoint or outcome
evidence differs from an observed empty list; coverage and scenario availability remain
explicit. Changing unknown handling requires a new definition revision in the server
request; the report retains the applied revision and hashes. The component
does not execute browser code or SQL and does not expose individual historical rows.

Run the synthetic HTTP example in `examples/targeting-impact` to exercise comparison,
save/re-read, export, and failure recovery without a campaign execution engine or DB.

### Retention offer console

`RetentionOfferConsole` consumes a `RetentionOfferView` from `RetentionOfferOperations`. It edits registered offer labels, display order and billing-period/refund-group targets, with a required audit reason. `canWrite` disables the editing surface; authenticated server operations enforce authority independently. `onSave` receives `RetentionOfferEdit`, and `onRefresh` loads the latest revision after saves or uncertain outcomes. The built-in direct cancellation action is independent of this offer policy.

The console reports initial and renewal sessions grouped by policy, subscription age at session creation and exact authoritative quote amount/currency. Scheduled cancellation, ended access and confirmed refunds are separate counts. Loading, empty, denied, error and partial-history states are explicit.

## Retention workbench

`RetentionWorkbench` renders the state from `createRetentionWorkbenchSource` in `@croco/admin-core`. Supply `state` and `onSelectMetric(selectionId, inputToken)`; fetch the selected denominator page from the server and pass it as `drilldown`. Use `drilldownState` for loading, denial or failure and `onNextPage` for bounded pagination. All metric formulas execute through metrics-core on the server; the browser only formats returned values.

Cards distinguish periodic retention, first-behavior cohort retention and frequency distributions. They show observed numerator/denominator counts, definition/version, timezone, source names, windows, completion cutoff and deleted-subject policy. Unestablished values remain explicit rather than displaying zero percent. Native buttons support keyboard selection; the denominator table reports inclusion/exclusion reasons without receiving raw behavior rows.

Pass the callback token to the server unchanged, including `onNextPage(selectionId, offset, inputToken)`. Set `drilldownState="stale"` when the source returns `admin-core/retention-stale-input`. Stale pages are hidden, including pages whose token differs from the displayed snapshot. The required `onReload` callback reloads aggregate results and clears the previous drilldown. Provider errors also expose this reload action; access denial remains explicit.

The retention workbench renders periodic window trends and first-behavior cohort cells from server-provided cards. Cell buttons use the same snapshot token as denominator inspection. Multiple registered window selections form the trend/cohort table; frequency buckets remain server-calculated.

## Research recruitment

`ResearchRecruitmentConsole` renders authorized `ResearchConsoleState`, group population,
invitation/acceptance/participation and shortage counts, replacement selection, contact history,
consent and private note controls. `onAction` must call server-owned `ResearchOperations` and
return a fresh authorized page; display permissions never replace server checks. Unknown external
acceptance requires verified provider reconciliation and retains its quota slot. Loading, empty,
denied, error and partial/unknown states do not imply nonparticipation or representative insight.

## Growth Model Workbench

`GrowthModelWorkbench` accepts an `initialRequest` and a `GrowthWorkbenchClient` wired to the server's
`createGrowthModelWorkbenchSource`. Mount a new component when changing authenticated scope or model
identity. Native labeled editors cover purpose, state evidence and version; structured editors cover
full definitions, horizon, initial population, per-step inflows, explicit probability-row transfers,
and backtest cutoff/window/error metric. Calculation always submits the actual inputs to the shared
server service. Edits invalidate displayed results and stale asynchronous responses cannot restore
them. Save submits the displayed analysis hash and expected report revision; saved versions can be
inspected alongside the current result.

Observed populations and transition denominators, user assumptions, calculated fractional projections
and historical errors are labeled separately. Unknown periods and zero-actual MAPE retain their
reasons; aggregate input does not claim verified individual membership. Tables scroll within their
containers and display rounding is never reused in simulation. Explicit loading/empty/partial/denied/
error states remain distinct. See [the independent local example](../../examples/growth-model/README.md).

## Learning workspace

`LearningWorkspace` edits the same `LearningRegistry` documents used by standalone APIs. It separates
facts, hypotheses (including inconclusive), interpretation limits, evidence references, decisions,
next actions and action/target/metric tags. It supports bounded search, history, aggregate JSON import,
copying to a distinct draft and an authorized export. It performs no experiment execution and exposes
a local experiment-draft action only when the host actually supplies that callback.

Bind callbacks to authenticated server service endpoints. `canWrite` and `canExport` describe UI
availability; they grant no server permission. Provide a complete, currently authorized initial draft
only when all fields are readable; otherwise provide denied/error state. The host must refresh
`accessRevision` whenever authentication, field policy or source privacy changes, and replace the
initial document with a freshly authorized view. That epoch clears old drafts, inspection, history,
exports and in-flight responses. Never retain a full document across a tenant or permission change.

Save retries reuse the command key for the same document and reason. A revision conflict retains the
local draft; “Load latest without replacing draft” displays the current saved version independently.
Only an explicit “Replace draft with latest” discards local edits. The UI uses the server's evidence
availability and storage result. Import validation runs in the browser for feedback and again on the
server before persistence.

[Standalone learning example](../../examples/customer-explorer/README.md#standalone-learning-workspace)
uses the real PostgreSQL adapter without constructing an Experiment or Customer Explorer service.
With that local example running, `node packages/admin-react/src/tests/learningWorkspaceBrowser.cjs`
(from repository root) exercises two editors, conflict recovery, inconclusive state, history, search,
export, copy, keyboard order, permission epoch reset and desktop/mobile overflow. Screenshots default
to `/tmp/croco-learning-2825-browser`, outside the checkout.

The workspace only replaces a draft with an `isComplete` view. A successful save whose response
is source-redacted keeps the submitted content and advances its revision. Switching records clears
revision history and its cursor, so audit pages always belong to the current document.

`AcquisitionInspector` from `@croco/admin-react/acquisition` displays shared-engine model windows,
versions, credits, selected touchpoint IDs, retained observed sources and separate self-report/referral
claims. Its state contract includes loading/empty/partial/denied/error/ready. It accepts only authorized,
masked results, performs no independent attribution, and offers an explicit keyboard-accessible refresh.
See [the standalone acquisition example](../../examples/acquisition).

## Public page inspector

`PublicPageInspector({ report })` renders the authorized `PublicPageInspection` shared with CLI/agent JSON, including ready, partial, denied and unavailable states, response status, revision and stable diagnostics. It accepts no raw HTML or executable structured-data input. The server owns authorization and inspection. See [the local application and browser checks](../../examples/public-pages/README.md).

## Enrichment Review Console

`EnrichmentReviewConsole` displays original availability, dictionary/model candidates, finite
labels, unknown/failure states, catalog/model/prompt/normalization versions, measured/estimated/unknown
usage, manual overrides and candidate differences. Approval requires an audit reason and evidence;
unreviewed batches cannot be exported by the server. Failed unchanged commands retain their
idempotency key. Delivery retries do not repeat inference, while an uncertain model retry requires
an explicit acknowledgement of possible duplicate billing.

The selected definition version survives reordering. If it disappears, the console selects the first
remaining version and ignores pending results for the removed version. The console waits for the
operation to finish and reloads the current page even if the response was lost. If that read fails,
use **Reload** to refresh the page before making further changes.
Without a definition, operators cannot classify, review or export labels.

Bind callbacks to `EnrichmentOperations` and change `scopeKey` with authenticated tenant or permission
revision. That epoch discards old drafts, results, exports and pending responses. Loading/denied/error
states hide originals. Server policy, not the presentation booleans, enforces read/review/export rights.
The [synthetic standalone example](../../examples/enrichment-review/README.md) uses PostgreSQL and
finite feature operations without Survey, Cohort or warehouse dependencies.

## Page Experience Panel

`PageExperiencePanel` renders aggregate funnel numerator/denominator values, separate domain-confirmed outcomes, known custom bounce, open/unknown observation and immutable report identity. Its loading, empty, partial, denied, unavailable and error states do not substitute zero for missing evidence. Supply only current authorized `MetricReadService` results, with GA4's original definition kept separate. See [the page experience fixture](../../examples/page-experience/README.md).
