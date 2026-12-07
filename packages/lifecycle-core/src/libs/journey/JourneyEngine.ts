import { Problem, ProblemCategory } from "@croco/problems-core";
import type {
  JourneyCheckSnapshot,
  JourneyCommand,
  JourneyDryRunResult,
  JourneyDryRunStep,
  JourneyDispatchProblemCode,
  JourneyContext,
  JourneyDefinition,
  JourneyEngineOptions,
  JourneyEntry,
  JourneyEpisode,
  JourneyNode,
  JourneyReference,
  JourneyReconciliation,
  JourneyScope,
} from "./types";

export class JourneyProblem extends Problem {
  constructor(code: string, message: string) {
    super(`lifecycle-core/journey-${code}`, ProblemCategory.Conflict, message);
  }
}
export function validateJourneyScope(scope: JourneyScope): void {
  if (!scope.appId?.trim() || !scope.environment?.trim() || !scope.tenantId?.trim())
    throw new JourneyProblem("scope", "App, environment and tenant are required");
}
function canonicalJourneyJson(value: JourneyDefinition | JourneyReconciliation): string {
  return JSON.stringify(value, (_key: string, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    );
  });
}
export class JourneyEngine {
  private readonly definitions = new Map<string, JourneyDefinition>();
  private readonly now: () => Date;
  constructor(private readonly options: JourneyEngineOptions) {
    this.now = options.now ?? (() => new Date());
  }
  private dateAfter(start: Date, intervalMs: number): Date {
    const result = new Date(start.getTime() + intervalMs);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0 || !Number.isFinite(result.getTime()))
      throw new JourneyProblem("definition", "Interval must be positive and fit the Date range");
    return result;
  }
  register(definition: JourneyDefinition): void {
    const key = JSON.stringify([definition.id, definition.version]);
    if (this.definitions.has(key))
      throw new JourneyProblem("version", "Definition version is immutable");
    if (
      !definition.id.trim() ||
      !definition.version.trim() ||
      !["once", "episode-key"].includes(definition.reentry) ||
      definition.nodes.length < 1 ||
      definition.nodes.length > 8 ||
      !Number.isFinite(definition.unknownRetryMs) ||
      definition.unknownRetryMs <= 0 ||
      !Number.isFinite(definition.unknownDeadlineMs) ||
      definition.unknownDeadlineMs <= 0
    )
      throw new JourneyProblem("definition", "Invalid bounded definition");
    const registeredAt = this.now();
    this.dateAfter(registeredAt, definition.unknownRetryMs);
    this.dateAfter(registeredAt, definition.unknownDeadlineMs);
    const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
    if (nodes.size !== definition.nodes.length || !nodes.has(definition.entry))
      throw new JourneyProblem("graph", "Duplicate node or missing entry");
    this.validateReference(definition.goal, false);
    const active = new Set<string>();
    const waitDurations = new Map<string, number>();
    const visit = (id: string): number => {
      if (active.has(id)) throw new JourneyProblem("graph", "Cycles are forbidden");
      const cachedDuration = waitDurations.get(id);
      if (cachedDuration !== undefined) return cachedDuration;
      const node = nodes.get(id);
      if (!node || !id.trim()) throw new JourneyProblem("graph", "Missing node");
      active.add(id);
      let waitDuration = 0;
      if (node.kind === "wait") {
        this.dateAfter(registeredAt, node.durationMs);
        waitDuration = node.durationMs + visit(node.next);
      } else if (node.kind === "action") {
        this.validateReference(node.action, true);
        waitDuration = visit(node.next);
      } else if (node.kind === "condition") {
        this.validateReference(node.predicate, false);
        waitDuration = Math.max(visit(node.matched), visit(node.unmatched));
      } else if (node.kind !== "end")
        throw new JourneyProblem("definition", "Unsupported node kind");
      active.delete(id);
      waitDurations.set(id, waitDuration);
      return waitDuration;
    };
    const waitDuration = visit(definition.entry);
    if (waitDurations.size !== nodes.size)
      throw new JourneyProblem("graph", "Unreachable nodes are forbidden");
    this.dateAfter(registeredAt, waitDuration + definition.unknownDeadlineMs);
    this.definitions.set(key, structuredClone(definition));
  }
  private validateReference(reference: JourneyReference, action: boolean): void {
    const registry = action ? this.options.actions : this.options.predicates;
    const registration = Object.hasOwn(registry, reference.registration)
      ? registry[reference.registration]
      : undefined;
    if (!registration) throw new JourneyProblem("registration", "Unregistered action or predicate");
    if (
      action &&
      !this.options.capabilities.includes(this.options.actions[reference.registration].capability)
    )
      throw new JourneyProblem("capability", "Action capability is unavailable");
    try {
      registration.validate(reference.params);
    } catch {
      throw new JourneyProblem("parameters", "Registered parameter validation failed");
    }
  }
  private definition(id: string, version: string): JourneyDefinition {
    const definition = this.definitions.get(JSON.stringify([id, version]));
    if (!definition) throw new JourneyProblem("version", "Definition version is unavailable");
    return definition;
  }
  private initial(definition: JourneyDefinition, input: JourneyEntry): JourneyEpisode {
    validateJourneyScope(input.scope);
    if (
      ![
        input.id,
        input.subject,
        input.businessObjectRef,
        input.episodeKey,
        input.sourceEventId,
      ].every((value) => value?.trim())
    )
      throw new JourneyProblem("entry", "Entry identity and sourceEventId are required");
    return {
      ...structuredClone(input),
      definitionId: definition.id,
      definitionVersion: definition.version,
      definitionSnapshot: canonicalJourneyJson(definition),
      reentryKey: JSON.stringify([
        definition.id,
        input.subject,
        input.businessObjectRef,
        definition.reentry === "once" ? null : input.episodeKey,
      ]),
      nodeId: definition.entry,
      wakeAt: null,
      status: "running",
      revision: 0,
      startedAt: this.now().toISOString(),
      unknownSince: null,
      unknownSource: null,
      reason: "entered",
      receipts: [],
      intents: [],
      commands: [],
      reconciliations: [],
    };
  }
  async enter(id: string, version: string, input: JourneyEntry): Promise<JourneyEpisode> {
    return (await this.options.store.create(this.initial(this.definition(id, version), input)))
      .episode;
  }
  private async load(scope: JourneyScope, id: string): Promise<JourneyEpisode> {
    validateJourneyScope(scope);
    const episode = await this.options.store.get(scope, id);
    if (!episode) throw new JourneyProblem("not-found", "Episode not found in scope");
    const registered = this.definition(episode.definitionId, episode.definitionVersion);
    if (canonicalJourneyJson(registered) !== episode.definitionSnapshot)
      throw new JourneyProblem(
        "version-drift",
        "Pinned definition differs from the registered version",
      );
    return episode;
  }
  private saveIfCurrent(previous: JourneyEpisode, next: JourneyEpisode): Promise<boolean> {
    next.revision = previous.revision + 1;
    return this.options.store.compareAndSet(previous.scope, previous.id, previous.revision, next);
  }
  private async save(previous: JourneyEpisode, next: JourneyEpisode): Promise<JourneyEpisode> {
    if (!(await this.saveIfCurrent(previous, next)))
      throw new JourneyProblem("stale-revision", "Episode changed concurrently");
    return next;
  }
  private receipt(episode: JourneyEpisode, reason: string, now: Date): void {
    episode.reason = reason;
    episode.receipts.push({
      nodeId: episode.nodeId,
      evaluatedAt: now.toISOString(),
      reason,
      sourceEventId: episode.sourceEventId,
    });
  }
  private clearUnknown(episode: JourneyEpisode): void {
    episode.unknownSince = null;
    episode.unknownSource = null;
  }
  private actionUnknownSource(checks: JourneyCheckSnapshot): string {
    if (checks.consent === "unknown") return "consent";
    if (checks.resource === "unknown") return "resource";
    return "goal";
  }
  private pendingUnknownSource(episode: JourneyEpisode): string | null {
    if (episode.unknownSince === null) return null;
    if (episode.unknownSource !== "goal") return episode.unknownSource;

    // Older episodes could record goal as the source while an action check was still unknown.
    for (let index = episode.receipts.length - 1; index >= 0; index--) {
      const receipt = episode.receipts[index];
      if (receipt.nodeId !== episode.nodeId) break;
      if (receipt.reason === "action-checks")
        return receipt.checks ? this.actionUnknownSource(receipt.checks) : "goal";
    }
    return "goal";
  }
  private defer(
    episode: JourneyEpisode,
    definition: JourneyDefinition,
    now: Date,
    source: string,
  ): void {
    episode.unknownSource = source;
    episode.unknownSince ??= now.toISOString();
    const deadline = this.dateAfter(
      new Date(episode.unknownSince),
      definition.unknownDeadlineMs,
    ).getTime();
    episode.status = now.getTime() >= deadline ? "failed" : "waiting";
    episode.wakeAt =
      episode.status === "waiting"
        ? this.dateAfter(
            now,
            Math.min(definition.unknownRetryMs, deadline - now.getTime()),
          ).toISOString()
        : null;
    this.receipt(
      episode,
      episode.status === "failed" ? "blocked-unknown-deadline" : "unknown-deferred",
      now,
    );
  }
  private async goal(
    definition: JourneyDefinition,
    context: JourneyContext,
  ): Promise<boolean | "unknown"> {
    return this.options.predicates[definition.goal.registration].evaluate(
      context,
      definition.goal.params,
    );
  }
  async tick(scope: JourneyScope, id: string, expectedRevision?: number): Promise<JourneyEpisode> {
    const previous = await this.load(scope, id);
    if (expectedRevision !== undefined && previous.revision !== expectedRevision) return previous;
    if (!["running", "waiting"].includes(previous.status)) return previous;
    const now = this.now();
    const definition = this.definition(previous.definitionId, previous.definitionVersion);
    const next = structuredClone(previous);
    const context = { episode: structuredClone(previous), now };
    const goal = await this.goal(definition, context);
    if (goal === true) {
      this.clearUnknown(next);
      next.status = "exited";
      next.wakeAt = null;
      this.receipt(next, "goal-achieved", now);
      return this.save(previous, next);
    }
    if (goal === "unknown") {
      this.defer(next, definition, now, this.pendingUnknownSource(next) ?? "goal");
      return this.save(previous, next);
    }
    if (previous.wakeAt && Date.parse(previous.wakeAt) > now.getTime()) {
      if (this.pendingUnknownSource(next) !== "goal") return previous;
      this.clearUnknown(next);
      return this.save(previous, next);
    }
    const node = definition.nodes.find((candidate) => candidate.id === previous.nodeId);
    if (!node) throw new JourneyProblem("node", "Pinned node is unavailable");
    if (node.kind === "action") return this.dispatch(previous, next, definition, node, now);
    if (node.kind === "wait") {
      this.clearUnknown(next);
      const entered = [...previous.receipts]
        .reverse()
        .find((receipt) => receipt.nodeId === node.id && receipt.reason === "wait-started");
      if (!entered) {
        next.status = "waiting";
        next.wakeAt = this.dateAfter(now, node.durationMs).toISOString();
        this.receipt(next, "wait-started", now);
      } else if (Date.parse(entered.evaluatedAt) + node.durationMs > now.getTime()) {
        next.status = "waiting";
        next.wakeAt = this.dateAfter(new Date(entered.evaluatedAt), node.durationMs).toISOString();
      } else {
        this.receipt(next, "wait-finished", now);
        next.nodeId = node.next;
        next.status = "running";
        next.wakeAt = null;
      }
    } else if (node.kind === "condition") {
      const result = await this.options.predicates[node.predicate.registration].evaluate(
        context,
        node.predicate.params,
      );
      if (result === "unknown") this.defer(next, definition, now, `condition:${node.id}`);
      else {
        this.clearUnknown(next);
        this.receipt(next, result ? "matched" : "no-match", now);
        next.nodeId = result ? node.matched : node.unmatched;
        next.status = "running";
        next.wakeAt = null;
      }
    } else {
      this.clearUnknown(next);
      next.status = "completed";
      next.wakeAt = null;
      this.receipt(next, "completed", now);
    }
    return this.save(previous, next);
  }
  private async dispatch(
    previous: JourneyEpisode,
    next: JourneyEpisode,
    definition: JourneyDefinition,
    node: Extract<JourneyNode, { kind: "action" }>,
    now: Date,
  ): Promise<JourneyEpisode> {
    const context = { episode: structuredClone(previous), now };
    const latest = await this.options.checkLatest(context);
    const goal = await this.goal(definition, context);
    const checks = { ...latest, goal, evaluatedAt: this.now().toISOString() };
    const executionReference = JSON.stringify(["journey", previous.id, node.id, previous.revision]);
    this.receipt(next, "action-checks", this.now());
    Object.assign(next.receipts[next.receipts.length - 1], { checks, executionReference });
    if (goal === true || latest.consent === false || latest.resource === false) {
      this.clearUnknown(next);
      next.status = "exited";
      next.wakeAt = null;
      this.receipt(
        next,
        goal === true
          ? "goal-achieved"
          : latest.consent === false
            ? "consent-denied"
            : "resource-invalid",
        now,
      );
      return this.save(previous, next);
    }
    if (goal === "unknown" || latest.consent === "unknown" || latest.resource === "unknown") {
      this.defer(next, definition, now, this.actionUnknownSource(checks));
      return this.save(previous, next);
    }
    this.clearUnknown(next);
    const identity = JSON.stringify([previous.scope, previous.id, node.id]);
    const intent = {
      episodeId: previous.id,
      nodeId: node.id,
      attemptIdentity: identity,
      idempotencyKey: identity,
      status: "admitted" as const,
      checks,
      executionReference,
    };
    next.intents.push(intent);
    next.status = "indeterminate";
    next.wakeAt = null;
    this.receipt(next, "dispatch-admitted", now);
    Object.assign(next.receipts[next.receipts.length - 1], { checks, executionReference });
    const admitted = await this.save(previous, next);
    let result: "accepted" | "rejected" | "indeterminate";
    let problemCode: JourneyDispatchProblemCode | undefined;
    try {
      result = await this.options.actions[node.action.registration].dispatch(
        context,
        node.action.params,
        intent,
      );
    } catch (error) {
      result = "indeterminate";
      problemCode =
        error instanceof Problem
          ? "lifecycle-core/journey-provider-problem"
          : "lifecycle-core/journey-provider-exception";
    }
    if (result === "indeterminate" && !problemCode)
      problemCode = "lifecycle-core/journey-acceptance-unknown";
    const evidence = { checks, executionReference, ...(problemCode ? { problemCode } : {}) };
    const finalized = structuredClone(admitted);
    Object.assign(finalized.intents[finalized.intents.length - 1], { status: result, ...evidence });
    finalized.status =
      result === "accepted" ? "running" : result === "rejected" ? "failed" : "indeterminate";
    this.receipt(finalized, `dispatch-${result}`, this.now());
    Object.assign(finalized.receipts[finalized.receipts.length - 1], evidence);
    if (result === "accepted") finalized.nodeId = node.next;
    // A concurrent operator stop/pause is authoritative after admission; accepted work is not retractable.
    if (
      !(await this.options.store.compareAndSet(admitted.scope, admitted.id, admitted.revision, {
        ...finalized,
        revision: admitted.revision + 1,
      }))
    ) {
      const current = await this.load(admitted.scope, admitted.id);
      const currentIntent = current.intents.find(
        (item) => item.attemptIdentity === intent.attemptIdentity,
      );
      if (current.status !== "exited" || currentIntent?.status !== "admitted") return current;
      const stopped = structuredClone(current);
      const stoppedIntent = stopped.intents.find(
        (item) => item.attemptIdentity === intent.attemptIdentity,
      );
      if (!stoppedIntent) throw new JourneyProblem("intent", "Admitted intent disappeared");
      Object.assign(stoppedIntent, { status: result, ...evidence });
      stopped.receipts.push({
        nodeId: node.id,
        evaluatedAt: this.now().toISOString(),
        reason: `dispatch-${result}-after-stop`,
        ...evidence,
        sourceEventId: stopped.sourceEventId,
      });
      if (await this.saveIfCurrent(current, stopped)) return stopped;
      const latest = await this.load(current.scope, current.id);
      if (latest.reconciliations.some((item) => item.attemptIdentity === intent.attemptIdentity))
        return latest;
      throw new JourneyProblem("stale-revision", "Episode changed concurrently");
    }
    return { ...finalized, revision: admitted.revision + 1 };
  }
  async command(scope: JourneyScope, id: string, command: JourneyCommand): Promise<JourneyEpisode> {
    if (
      ![command.actor, command.reason, command.idempotencyKey].every((value) => value?.trim()) ||
      !["pause", "resume", "stop"].includes(command.type)
    )
      throw new JourneyProblem("command", "Actor, reason and command identity are required");
    const previous = await this.load(scope, id);
    const existing = previous.commands.find(
      (item) => item.idempotencyKey === command.idempotencyKey,
    );
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(command))
        throw new JourneyProblem("command-conflict", "Command identity reused");
      return previous;
    }
    if (previous.revision !== command.expectedRevision)
      throw new JourneyProblem("stale-revision", "Episode changed concurrently");
    const next = structuredClone(previous);
    if (command.type === "pause" && ["running", "waiting"].includes(previous.status))
      next.status = "paused";
    else if (command.type === "resume" && previous.status === "paused") {
      next.status = "running";
      const definition = this.definition(previous.definitionId, previous.definitionVersion);
      const node = definition.nodes.find((item) => item.id === previous.nodeId);
      if (node?.kind === "wait") {
        next.status = "waiting";
        next.wakeAt = this.dateAfter(this.now(), node.durationMs).toISOString();
        this.receipt(next, "wait-started", this.now());
      } else next.wakeAt = null;
    } else if (
      command.type === "stop" &&
      ["running", "waiting", "paused", "indeterminate"].includes(previous.status)
    ) {
      next.status = "exited";
      next.wakeAt = null;
    } else throw new JourneyProblem("transition", "Unsupported episode transition");
    next.commands.push(structuredClone(command));
    this.receipt(next, `operator-${command.type}`, this.now());
    return this.save(previous, next);
  }
  async reconcile(
    scope: JourneyScope,
    id: string,
    reconciliation: JourneyReconciliation,
  ): Promise<JourneyEpisode> {
    if (
      ![
        reconciliation.actor,
        reconciliation.reason,
        reconciliation.proofReference,
        reconciliation.idempotencyKey,
        reconciliation.attemptIdentity,
      ].every((value) => value?.trim()) ||
      !["accepted", "rejected"].includes(reconciliation.outcome)
    )
      throw new JourneyProblem("reconciliation", "Acceptance proof and actor audit are required");
    const previous = await this.load(scope, id);
    if (this.isReconciliationReplay(previous, reconciliation)) return previous;
    if (previous.revision !== reconciliation.expectedRevision)
      throw new JourneyProblem("stale-revision", "Episode changed concurrently");
    const stopped = previous.status === "exited";
    if (!stopped && previous.status !== "indeterminate")
      throw new JourneyProblem("transition", "Only uncertain acceptance can be reconciled");
    const next = structuredClone(previous);
    const intent = next.intents.find(
      (item) => item.attemptIdentity === reconciliation.attemptIdentity,
    );
    const node = this.definition(previous.definitionId, previous.definitionVersion).nodes.find(
      (item) => item.id === previous.nodeId,
    );
    if (
      !intent ||
      !["admitted", "indeterminate"].includes(intent.status) ||
      node?.kind !== "action" ||
      intent.nodeId !== node.id
    )
      throw new JourneyProblem("reconciliation", "Uncertain action intent is unavailable");
    intent.status = reconciliation.outcome;
    this.receipt(next, `reconciled-${reconciliation.outcome}`, this.now());
    if (stopped) {
      next.reason = previous.reason;
    } else {
      next.status = reconciliation.outcome === "accepted" ? "running" : "failed";
      next.wakeAt = null;
      this.clearUnknown(next);
      if (reconciliation.outcome === "accepted") next.nodeId = node.next;
    }
    next.reconciliations.push(structuredClone(reconciliation));
    if (await this.saveIfCurrent(previous, next)) return next;

    const current = await this.load(scope, id);
    if (this.isReconciliationReplay(current, reconciliation)) return current;
    throw new JourneyProblem("stale-revision", "Episode changed concurrently");
  }
  private isReconciliationReplay(
    episode: JourneyEpisode,
    reconciliation: JourneyReconciliation,
  ): boolean {
    const existing = episode.reconciliations.find(
      (item) => item.idempotencyKey === reconciliation.idempotencyKey,
    );
    if (!existing) return false;
    if (canonicalJourneyJson(existing) !== canonicalJourneyJson(reconciliation))
      throw new JourneyProblem("command-conflict", "Reconciliation identity reused");
    return true;
  }
  async dryRun(id: string, version: string, input: JourneyEntry): Promise<JourneyDryRunResult> {
    const definition = this.definition(id, version);
    const episode = this.initial(definition, input);
    let projectedAt = this.now();
    const context = { episode: structuredClone(episode), now: projectedAt };
    let goal = await this.goal(definition, context);
    let checks = await this.options.checkLatest(context);
    const steps: JourneyDryRunStep[] = [];
    let nodeId = definition.entry;
    for (let index = 0; index < definition.nodes.length; index++) {
      const node = definition.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) throw new JourneyProblem("node", "Dry-run node is unavailable");
      context.episode.nodeId = nodeId;
      context.now = projectedAt;
      if (index > 0) goal = await this.goal(definition, context);
      if (node.kind === "action") {
        checks = await this.options.checkLatest(context);
        goal = await this.goal(definition, context);
      }
      const step: JourneyDryRunStep = {
        nodeId,
        kind: node.kind,
        outcome: "completed",
        reason: "completed",
        evaluatedAt: this.now().toISOString(),
        projectedAt: projectedAt.toISOString(),
        checks: { goal, ...checks },
      };
      if (
        goal === true ||
        (node.kind === "action" && (checks.consent === false || checks.resource === false))
      ) {
        step.outcome = "suppressed";
        step.reason =
          goal === true
            ? "goal-achieved"
            : checks.consent === false
              ? "consent-denied"
              : "resource-invalid";
        context.episode.status = "exited";
        context.episode.wakeAt = null;
        this.receipt(context.episode, step.reason, projectedAt);
        context.episode.revision++;
        steps.push(step);
        break;
      }
      let unknown =
        goal === "unknown" ||
        (node.kind === "action" && (checks.consent === "unknown" || checks.resource === "unknown"));
      if (!unknown && node.kind === "condition") {
        const matched = await this.options.predicates[node.predicate.registration].evaluate(
          context,
          node.predicate.params,
        );
        step.conditionResult = matched;
        unknown = matched === "unknown";
        if (!unknown) {
          step.outcome = matched ? "matched" : "no-match";
          step.reason = step.outcome;
          this.receipt(context.episode, step.reason, projectedAt);
          context.episode.status = "running";
          context.episode.wakeAt = null;
          context.episode.unknownSince = null;
          context.episode.revision++;
          nodeId = matched ? node.matched : node.unmatched;
        }
      }
      if (unknown) {
        step.outcome = "deferred";
        step.reason = "unknown-deferred";
        step.wakeAt = this.dateAfter(
          projectedAt,
          Math.min(definition.unknownRetryMs, definition.unknownDeadlineMs),
        ).toISOString();
        step.deadlineAt = this.dateAfter(projectedAt, definition.unknownDeadlineMs).toISOString();
        step.deadlineReason = "blocked-unknown-deadline";
        this.defer(
          context.episode,
          definition,
          projectedAt,
          goal === "unknown"
            ? "goal"
            : node.kind === "condition"
              ? `condition:${node.id}`
              : checks.consent === "unknown"
                ? "consent"
                : "resource",
        );
        context.episode.revision++;
        steps.push(step);
        break;
      }
      if (node.kind === "wait") {
        context.episode.status = "waiting";
        context.episode.wakeAt = this.dateAfter(projectedAt, node.durationMs).toISOString();
        this.receipt(context.episode, "wait-started", projectedAt);
        context.episode.revision++;
        projectedAt = new Date(context.episode.wakeAt);
        context.now = projectedAt;
        goal = await this.goal(definition, context);
        if (goal !== false) {
          step.checks.goal = goal;
          step.projectedAt = projectedAt.toISOString();
          if (goal === true) {
            step.outcome = "suppressed";
            step.reason = "goal-achieved";
            context.episode.status = "exited";
            context.episode.wakeAt = null;
            this.receipt(context.episode, step.reason, projectedAt);
          } else {
            step.outcome = "deferred";
            step.reason = "unknown-deferred";
            this.defer(context.episode, definition, projectedAt, "goal");
            step.wakeAt = context.episode.wakeAt ?? undefined;
            step.deadlineAt = this.dateAfter(
              projectedAt,
              definition.unknownDeadlineMs,
            ).toISOString();
            step.deadlineReason = "blocked-unknown-deadline";
          }
          context.episode.revision++;
          steps.push(step);
          break;
        }
        this.receipt(context.episode, "wait-finished", projectedAt);
        context.episode.status = "running";
        context.episode.wakeAt = null;
        context.episode.unknownSince = null;
        context.episode.revision++;
        step.outcome = "wait";
        step.reason = "wait-projected";
        step.wakeAt = projectedAt.toISOString();
        nodeId = node.next;
      } else if (node.kind === "action") {
        step.outcome = "proposed";
        step.reason = "action-proposed";
        // Provider acceptance is unknown in dry-run; retain only the proposed transition.
        this.receipt(context.episode, "action-proposed", projectedAt);
        context.episode.status = "running";
        context.episode.wakeAt = null;
        context.episode.unknownSince = null;
        nodeId = node.next;
      } else if (node.kind === "end") {
        context.episode.status = "completed";
        context.episode.wakeAt = null;
        this.receipt(context.episode, "completed", projectedAt);
        context.episode.revision++;
      }
      steps.push(step);
      if (node.kind === "end") break;
    }
    return { episode, goal, checks, nodes: structuredClone(definition.nodes), steps };
  }
}
