// croco-test-clock: controlled
import { fixedClock } from "@croco/testing";
import {
  ExecutionManagerImpl,
  ExecutionStore,
  type CreateExecutionRecordParams,
  type Execution,
  type ExecutionStatus,
  type ListExecutionsOptions,
  type ListRunningExecutionsOptions,
} from "@croco/execution-core";
import { Problem, ProblemCategory } from "@croco/problems-core";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  Audience,
  AudienceRegistry,
  CampaignRegistry,
  defineCampaign,
  type AudienceContext,
  type AudienceSource,
} from "../libs/CampaignContracts";
import {
  InMemoryCampaignStore,
  decodeCampaignSnapshotData,
  encodeCampaignSnapshotData,
  campaignScopeForTenant,
  type AppendCampaignSnapshotMembersInput,
  type CampaignMemberOutcome,
  type RecordCampaignMemberOutcomeInput,
} from "../libs/CampaignStore";
import {
  CampaignBroadcastService,
  CampaignExecutionInvalidProblem,
  CampaignExecutionNotReadyProblem,
  CampaignSnapshotCreationProblem,
  CampaignSnapshotService,
  type CampaignExecutionPublication,
  type CampaignExecutionPublisher,
  type CampaignMessageSender,
} from "../libs/CampaignServices";
import {
  EngagementService,
  InMemoryMessageRendererResolver,
  InMemoryRecipientDirectory,
  RegistryEngagementMessageRenderer,
  type EngagementSendCommand,
  type EngagementSendResult,
} from "../libs/EngagementService";
import { InMemoryEngagementStore } from "../libs/InMemoryEngagementStore";
import {
  defineMessage,
  MessageRendererRegistry,
  Renders,
  type AnyMessage,
  type MessageRenderer,
} from "../libs/MessageContracts";

type TrialMember = Readonly<{
  recipient: Readonly<{ tenantId: string; userId: string }>;
  subscriptionId: string;
  firstName: string;
  trialEndsAt: Date;
  invalidData?: boolean;
  invalidKey?: boolean;
  invalidRecipient?: boolean;
  throwMapping?: boolean;
}>;

@Audience("inactive-trials")
class InactiveTrials implements AudienceSource<TrialMember> {
  calls = 0;
  throwAfter?: number;

  constructor(public membersList: readonly TrialMember[]) {}

  estimate(): number {
    return this.membersList.length;
  }

  async *members(_context: AudienceContext): AsyncIterable<TrialMember> {
    this.calls += 1;
    for (const [index, member] of this.membersList.entries()) {
      if (index === this.throwAfter) throw new Error("audience unavailable");
      yield member;
    }
  }
}

const TrialEnding = defineMessage({
  id: "trial-ending",
  topic: "billing",
  data: z
    .object({
      firstName: z.string(),
      trialEndsAt: z.date(),
    })
    .strict(),
  channels: ["email"],
});

@Renders(TrialEnding)
class CampaignTrialRenderer implements MessageRenderer<typeof TrialEnding> {
  email() {
    return { subject: "Trial ending", html: "<p>Trial ending</p>", text: "Trial ending" };
  }
}

const TrialReminder = defineCampaign({
  id: "trial-reminder",
  version: "2026-09-01",
  audience: InactiveTrials,
  message: TrialEnding,
  map: (member) => {
    if (member.throwMapping) throw new Error("mapper unavailable");
    return {
      recipient: member.invalidRecipient ? { tenantId: "", userId: "" } : member.recipient,
      data: {
        firstName: member.invalidData ? (1 as unknown as string) : member.firstName,
        trialEndsAt: member.trialEndsAt,
      },
      key: member.invalidKey ? "" : member.subscriptionId,
    };
  },
});

const TENANT_SCOPE = campaignScopeForTenant("tenant-1");

function trialMembers(count: number, tenantId = "tenant-1"): readonly TrialMember[] {
  return Array.from({ length: count }, (_, index) => ({
    recipient: { tenantId, userId: `user-${index}` },
    subscriptionId: `subscription-${index}`,
    firstName: `Member ${index}`,
    trialEndsAt: new Date("2026-09-30T00:00:00.000Z"),
  }));
}

class CampaignDependencyProblem extends Problem {
  constructor(retryable: boolean) {
    super("test/dependency-failed", ProblemCategory.InternalServerError, "dependency unavailable", {
      extensions: { retryable },
    });
  }
}

class RecordingCampaignStore extends InMemoryCampaignStore {
  largestAppend = 0;

  override async appendSnapshotMembers(input: AppendCampaignSnapshotMembersInput) {
    this.largestAppend = Math.max(this.largestAppend, input.members.length);
    return super.appendSnapshotMembers(input);
  }
}

class FailOnceCampaignStore extends RecordingCampaignStore {
  failNextOutcome = true;

  override async recordMemberOutcome(
    input: RecordCampaignMemberOutcomeInput,
  ): Promise<CampaignMemberOutcome> {
    if (this.failNextOutcome) {
      this.failNextOutcome = false;
      throw new Error("campaign outcome store unavailable");
    }
    return super.recordMemberOutcome(input);
  }
}

class FakeCampaignSender implements CampaignMessageSender {
  active = 0;
  maxActive = 0;
  attempts = new Map<string, number>();
  logicalExecutionIds = new Map<string, string>();
  commands: Readonly<{ recipientId: string; key: string; campaignId?: string }>[] = [];
  onSend?: (command: Readonly<{ recipientId: string; key: string }>) => Promise<void>;

  async send<TMessage extends AnyMessage>(
    _message: TMessage,
    command: EngagementSendCommand<TMessage>,
  ): Promise<EngagementSendResult> {
    const call = {
      recipientId: command.recipient.userId,
      key: command.key,
      campaignId: command.campaignId,
    };
    this.commands = [...this.commands, call];
    this.attempts.set(command.key, (this.attempts.get(command.key) ?? 0) + 1);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      await this.onSend?.(call);
      if (command.recipient.userId === "user-2") {
        return {
          status: "suppressed",
          reason: "preference",
          channelResults: [{ channel: "email", status: "suppressed", reason: "preference" }],
        };
      }
      if (command.recipient.userId === "user-3") {
        throw new CampaignExecutionInvalidProblem("renderer unavailable");
      }
      const executionId =
        this.logicalExecutionIds.get(command.key) ?? `send-${this.logicalExecutionIds.size + 1}`;
      this.logicalExecutionIds.set(command.key, executionId);
      return {
        status: "queued",
        executionIds: [executionId],
        channelResults: [{ channel: "email", status: "queued", executionIds: [executionId] }],
      };
    } finally {
      this.active -= 1;
    }
  }
}

class MemoryExecutionStore extends ExecutionStore {
  private readonly executions = new Map<string, Execution>();
  private sequence = 0;

  constructor(private readonly clock: () => Date) {
    super();
  }

  async create(params: CreateExecutionRecordParams): Promise<Execution> {
    if (params.idempotencyKey !== undefined) {
      const existing = await this.findByIdempotencyKey(params.idempotencyKey);
      if (existing !== null) return existing;
    }
    const execution: Execution = {
      ...params,
      id: `execution-${(this.sequence += 1)}`,
      type: params.type,
      status: "pending",
      attempts: 0,
      maxAttempts: params.maxAttempts ?? 1,
      createdAt: this.clock(),
      checkpoints: {},
    };
    this.executions.set(execution.id, cloneExecution(execution));
    return cloneExecution(execution);
  }

  async findById(id: string): Promise<Execution | null> {
    const execution = this.executions.get(id);
    return execution === undefined ? null : cloneExecution(execution);
  }

  async findByIdempotencyKey(key: string): Promise<Execution | null> {
    const execution = [...this.executions.values()].find(
      (candidate) => candidate.idempotencyKey === key,
    );
    return execution === undefined ? null : cloneExecution(execution);
  }

  async update(id: string, data: Partial<Execution>): Promise<Execution> {
    const execution = this.require(id);
    const updated = { ...execution, ...data };
    this.executions.set(id, cloneExecution(updated));
    return cloneExecution(updated);
  }

  async mergeCheckpoint(id: string, key: string, value: unknown): Promise<Execution> {
    const execution = this.require(id);
    return this.update(id, { checkpoints: { ...execution.checkpoints, [key]: value } });
  }

  async updateIfStatus(
    id: string,
    expectedStatus: ExecutionStatus,
    data: Partial<Execution>,
  ): Promise<Execution | null> {
    const execution = this.require(id);
    return execution.status === expectedStatus ? this.update(id, data) : null;
  }

  async listRunning(options: ListRunningExecutionsOptions): Promise<Execution[]> {
    return [...this.executions.values()]
      .filter((execution) => execution.status === "running")
      .filter((execution) => options.afterId === undefined || execution.id > options.afterId)
      .sort((left, right) => left.id.localeCompare(right.id))
      .slice(0, options.limit)
      .map(cloneExecution);
  }

  async list(options: ListExecutionsOptions = {}): Promise<Execution[]> {
    return [...this.executions.values()]
      .filter((execution) => options.status === undefined || execution.status === options.status)
      .filter((execution) => options.type === undefined || execution.type === options.type)
      .slice(
        options.offset ?? 0,
        (options.offset ?? 0) + (options.limit ?? Number.MAX_SAFE_INTEGER),
      )
      .map(cloneExecution);
  }

  async delete(id: string): Promise<void> {
    this.executions.delete(id);
  }

  private require(id: string): Execution {
    const execution = this.executions.get(id);
    if (execution === undefined) throw new Error(`Missing execution ${id}`);
    return execution;
  }
}

class RecordingPublisher implements CampaignExecutionPublisher {
  publications: CampaignExecutionPublication[] = [];

  async publish(input: CampaignExecutionPublication): Promise<void> {
    this.publications.push(input);
  }
}

function cloneExecution(execution: Execution): Execution {
  return {
    ...execution,
    createdAt: new Date(execution.createdAt),
    ...(execution.startedAt === undefined ? {} : { startedAt: new Date(execution.startedAt) }),
    ...(execution.completedAt === undefined
      ? {}
      : { completedAt: new Date(execution.completedAt) }),
    ...(execution.scheduledFor === undefined
      ? {}
      : { scheduledFor: new Date(execution.scheduledFor) }),
    checkpoints: { ...execution.checkpoints },
    metadata: execution.metadata === undefined ? undefined : { ...execution.metadata },
  };
}

function createFixture(
  members: readonly TrialMember[],
  store: RecordingCampaignStore = new RecordingCampaignStore(),
  publisher?: CampaignExecutionPublisher,
) {
  const time = fixedClock("2026-09-01T00:00:00.000Z");
  const clock = () => time.now;
  const source = new InactiveTrials(members);
  const audiences = new AudienceRegistry();
  audiences.register(InactiveTrials, source);
  const campaigns = new CampaignRegistry();
  campaigns.register(TrialReminder);
  const executionManager = new ExecutionManagerImpl(new MemoryExecutionStore(clock), {
    clock,
  });
  const sender = new FakeCampaignSender();
  const snapshots = new CampaignSnapshotService(audiences, store, clock, () => "snapshot-1");
  const broadcasts = new CampaignBroadcastService(
    campaigns,
    store,
    executionManager,
    sender,
    publisher,
    clock,
  );
  return { source, campaigns, executionManager, sender, snapshots, broadcasts, store, time, clock };
}

describe("CampaignServices", () => {
  it.each([
    { boundary: "store", retryable: false, expectedRetryable: false },
    { boundary: "store", retryable: true, expectedRetryable: true },
    { boundary: "directory", retryable: false, expectedRetryable: false },
    { boundary: "directory", retryable: true, expectedRetryable: true },
    { boundary: "suppression", retryable: false, expectedRetryable: false },
    { boundary: "suppression", retryable: true, expectedRetryable: true },
    { boundary: "render", retryable: true, expectedRetryable: false },
    { boundary: "dispatch", retryable: false, expectedRetryable: false },
    { boundary: "dispatch", retryable: true, expectedRetryable: true },
    { boundary: "dispatch", retryable: undefined, expectedRetryable: true },
  ] as const)(
    "applies real engagement $boundary retry policy for cause retryable=$retryable",
    async ({ boundary, retryable, expectedRetryable }) => {
      const fixture = createFixture(trialMembers(1));
      const directory = new InMemoryRecipientDirectory([
        {
          recipient: { tenantId: "tenant-1", userId: "user-0" },
          email: { id: "email-0", address: "member@example.com" },
          push: [],
        },
      ]);
      const renderer = new CampaignTrialRenderer();
      const registry = new MessageRendererRegistry();
      registry.registerMessage(TrialEnding);
      registry.registerRenderer(CampaignTrialRenderer);
      registry.bootstrap();
      const resolver = new InMemoryMessageRendererResolver();
      resolver.register(TrialEnding, renderer);
      const suppressions = { evaluate: vi.fn(async () => ({ suppressed: false })) };
      const dispatch = vi.fn(async () => ({ executionId: "notification-1" }));
      const engagementStore = new InMemoryEngagementStore(undefined, fixture.clock);
      const failure =
        retryable === undefined
          ? new Error("dependency unavailable")
          : new CampaignDependencyProblem(retryable);
      const lookup = vi.spyOn(directory, "resolve");
      const findDispatch = vi.spyOn(engagementStore, "findByIdentity");
      const render = vi.spyOn(renderer, "email");
      switch (boundary) {
        case "store":
          findDispatch.mockRejectedValueOnce(failure);
          break;
        case "directory":
          lookup.mockRejectedValueOnce(failure);
          break;
        case "suppression":
          suppressions.evaluate.mockRejectedValueOnce(failure);
          break;
        case "render":
          render.mockImplementationOnce(() => {
            throw failure;
          });
          break;
        case "dispatch":
          dispatch.mockRejectedValueOnce(failure);
          break;
      }
      const sender = new EngagementService(
        directory,
        new RegistryEngagementMessageRenderer(registry, resolver),
        { prepareDispatch: () => ({ dispatch }) },
        suppressions,
        boundary === "store" ? engagementStore : undefined,
        fixture.clock,
      );
      const send = vi.spyOn(sender, "send");
      const broadcasts = new CampaignBroadcastService(
        fixture.campaigns,
        fixture.store,
        fixture.executionManager,
        sender,
        undefined,
        fixture.clock,
      );
      const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
        tenantId: "tenant-1",
      });
      const execution = await broadcasts.createExecution(TrialReminder, TENANT_SCOPE, snapshot.id, {
        pageSize: 1,
        concurrency: 1,
        maxAttempts: 2,
      });

      if (expectedRetryable) {
        await expect(broadcasts.execute(execution.id)).rejects.toMatchObject({
          extensions: { retryable: true },
        });
        await expect(fixture.executionManager.get(execution.id)).resolves.toMatchObject({
          status: "retrying",
          attempts: 1,
        });
      } else {
        await expect(broadcasts.execute(execution.id)).resolves.toMatchObject({
          execution: { status: "completed", attempts: 1 },
          progress: { failed: 1, queued: 0, completed: 1 },
        });
      }
      await expect(
        fixture.store.getMemberOutcome(TENANT_SCOPE, snapshot.id, "subscription-0"),
      ).resolves.toMatchObject({ status: "failed", retryable: expectedRetryable });

      const result = await broadcasts.execute(execution.id);
      expect(result.execution).toMatchObject({
        status: "completed",
        attempts: expectedRetryable ? 2 : 1,
      });
      expect(result.progress).toMatchObject({
        queued: expectedRetryable ? 1 : 0,
        failed: expectedRetryable ? 0 : 1,
        completed: 1,
        pending: 0,
      });
      expect(send).toHaveBeenCalledTimes(expectedRetryable ? 2 : 1);
      expect(dispatch).toHaveBeenCalledTimes(
        boundary === "dispatch" ? (expectedRetryable ? 2 : 1) : expectedRetryable ? 1 : 0,
      );
      expect(fixture.source.calls).toBe(1);
      if (expectedRetryable) {
        expect(send.mock.calls[1]?.[1].key).toBe(send.mock.calls[0]?.[1].key);
        await expect(
          fixture.store.getMemberOutcome(TENANT_SCOPE, snapshot.id, "subscription-0"),
        ).resolves.toMatchObject({ status: "queued" });
      }
    },
  );

  it.each(["normalized", "legacy"] as const)(
    "replays %s data through a fresh sender after a failed dispatch",
    async (format) => {
      let defaults = 0;
      const message = defineMessage({
        id: "welcome",
        topic: "billing",
        channels: ["email"],
        data: z.object({
          sequence: z.number().default(() => ++defaults),
          name: z.string().transform((name) => name.length),
        }),
      });
      const mapperData = (name: string): z.input<typeof message.data> => {
        const raw = { name, scratch: new Map(), privateNote: "omit" };
        return raw;
      };
      const campaign = defineCampaign({
        id: "welcome-campaign",
        version: "1",
        audience: InactiveTrials,
        message,
        map: (member) => ({
          recipient: member.recipient,
          key: member.subscriptionId,
          data: mapperData(member.firstName),
        }),
      });
      const fixture = createFixture(trialMembers(1));
      fixture.campaigns.register(campaign);
      const { snapshot } = await fixture.snapshots.createSnapshot(campaign, {
        tenantId: "tenant-1",
      });
      const { members } = await fixture.store.listSnapshotMembers(TENANT_SCOPE, snapshot.id, {
        limit: 1,
      });
      const member = members[0];
      expect(member?.state).toBe("ready");
      if (member?.state !== "ready") return;
      const expected = { sequence: 1, name: 8 };
      expect(decodeCampaignSnapshotData(member.data)).toEqual(expected);
      const persisted =
        format === "legacy"
          ? encodeCampaignSnapshotData({ name: "Member 0", sequence: 1 })
          : JSON.parse(JSON.stringify(member.data));
      vi.spyOn(fixture.store, "listSnapshotMembers").mockResolvedValue({
        members: [{ ...member, data: persisted }],
      });
      const rendered: unknown[] = [];
      @Renders(message)
      class WelcomeRenderer implements MessageRenderer<typeof message> {
        email({ data }: { data: typeof expected }) {
          rendered.push(data);
          return { subject: Object.values(data).join(","), html: "<p>Hi</p>", text: "Hi" };
        }
      }
      const dispatch = vi
        .fn(async () => ({ executionId: "sent" }))
        .mockRejectedValueOnce(new CampaignDependencyProblem(true));
      const restart = () => {
        const registry = new MessageRendererRegistry();
        registry.registerMessage(message);
        registry.registerRenderer(WelcomeRenderer);
        registry.bootstrap();
        const resolver = new InMemoryMessageRendererResolver();
        resolver.register(message, new WelcomeRenderer());
        const sender = new EngagementService(
          new InMemoryRecipientDirectory([
            {
              recipient: member.recipient,
              email: { id: "email", address: "member@example.com" },
              push: [],
            },
          ]),
          new RegistryEngagementMessageRenderer(registry, resolver),
          { prepareDispatch: () => ({ dispatch }) },
          undefined,
          undefined,
          fixture.clock,
        );
        return new CampaignBroadcastService(
          fixture.campaigns,
          fixture.store,
          fixture.executionManager,
          {
            send: async (definition, command) => {
              expect(definition.data.parse(command.data)).toEqual(expected);
              const direct = await registry.render(
                definition,
                resolver.resolve(definition),
                "email",
                command.data,
              );
              expect(direct.subject).toBe("1,8");
              const pending = sender.send(definition, { ...command });
              if (typeof command.data === "object" && command.data !== null) {
                Object.assign(command.data, { name: 41 });
              }
              return pending;
            },
          },
          undefined,
          fixture.clock,
        );
      };
      const execution = await restart().createExecution(campaign, TENANT_SCOPE, snapshot.id, {
        maxAttempts: 2,
      });
      await expect(restart().execute(execution.id)).rejects.toMatchObject({
        extensions: { retryable: true },
      });
      await expect(restart().execute(execution.id)).resolves.toMatchObject({
        progress: { queued: 1 },
      });
      expect(rendered).toEqual([expected, expected, expected, expected]);
      expect(defaults).toBe(1);
    },
  );

  it("rejects an earlier snapshot after a validation rule and campaign version change", async () => {
    const fixture = createFixture(trialMembers(1));
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const campaigns = new CampaignRegistry();
    const updated = defineCampaign({
      id: TrialReminder.id,
      version: "2026-09-02",
      audience: InactiveTrials,
      message: defineMessage({
        id: TrialEnding.id,
        topic: TrialEnding.topic,
        channels: TrialEnding.channels,
        data: TrialEnding.data.extend({ firstName: z.string().regex(/^Verified/) }),
      }),
      map: TrialReminder.map,
    });
    campaigns.register(updated);
    const broadcasts = new CampaignBroadcastService(
      campaigns,
      fixture.store,
      fixture.executionManager,
      fixture.sender,
      undefined,
      fixture.clock,
    );
    await expect(broadcasts.broadcast(updated, TENANT_SCOPE, snapshot.id)).rejects.toMatchObject({
      code: "engagement-core/campaign-definition-mismatch",
    });
    expect(fixture.sender.commands).toEqual([]);
  });

  it("rejects altered parsed data before sending", async () => {
    const fixture = createFixture(trialMembers(1));
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const { members } = await fixture.store.listSnapshotMembers(TENANT_SCOPE, snapshot.id, {
      limit: 1,
    });
    const member = members[0];
    expect(member?.state).toBe("ready");
    if (member?.state !== "ready") return;
    vi.spyOn(fixture.store, "listSnapshotMembers").mockResolvedValue({
      members: [{ ...member, data: { ...member.data, type: "string", value: "altered" } }],
    });
    await fixture.broadcasts.broadcast(TrialReminder, TENANT_SCOPE, snapshot.id);
    expect(fixture.sender.commands).toEqual([]);
    await expect(
      fixture.store.getMemberOutcome(TENANT_SCOPE, snapshot.id, member.memberKey),
    ).resolves.toMatchObject({
      status: "failed",
      failureCode: "engagement-core/campaign-snapshot-payload-invalid",
      retryable: false,
    });
  });

  it("rejects lossy nested schema output but preserves dense arrays", async () => {
    class Names extends Array<string> {
      first() {
        return this[0];
      }
    }
    class StartDate extends Date {}
    const fixture = createFixture(trialMembers(10));
    const campaign = defineCampaign({
      id: "lossless",
      version: "1",
      audience: InactiveTrials,
      message: defineMessage({
        id: "items",
        topic: "billing",
        channels: ["email"],
        data: z.string().transform((name) => {
          if (name === "Member 0") {
            const items: string[] = [];
            items[1] = name;
            return { items };
          }
          if (name === "Member 1") return { items: [{ label: undefined }] };
          if (name === "Member 2") return { items: /(\w+)/.exec(name) };
          if (name === "Member 3") return { items: { [Symbol("label")]: name } };
          if (name === "Member 4") return { items: Object.assign(new Date(0), { label: name }) };
          if (name === "Member 5") return { items: [Math.trunc(-0.1)] };
          if (name === "Member 6") return { items: new Names(name) };
          if (name === "Member 7") return { items: new StartDate(0) };
          if (name === "Member 8") return { items: Object.create(null) };
          return { items: [0, null, { label: name }] };
        }),
      }),
      map: (member) => ({
        recipient: member.recipient,
        key: member.subscriptionId,
        data: member.firstName,
      }),
    });
    const { snapshot } = await fixture.snapshots.createSnapshot(campaign, { tenantId: "tenant-1" });
    const { members } = await fixture.store.listSnapshotMembers(TENANT_SCOPE, snapshot.id, {
      limit: 10,
    });
    const failure = {
      state: "mapping-failed",
      failureCode: "engagement-core/campaign-snapshot-payload-invalid",
    };
    expect(members).toHaveLength(10);
    for (const invalid of members.slice(0, 9)) expect.soft(invalid).toMatchObject(failure);
    const dense = members[9];
    expect(dense?.state).toBe("ready");
    if (dense?.state === "ready") {
      expect(decodeCampaignSnapshotData(JSON.parse(JSON.stringify(dense.data)))).toStrictEqual({
        items: [0, null, { label: "Member 9" }],
      });
    }
  });

  it("records a mapping failure when the schema produces unsupported snapshot data", async () => {
    const fixture = createFixture(trialMembers(1));
    const campaign = defineCampaign({
      id: "unsupported",
      version: "1",
      audience: InactiveTrials,
      message: defineMessage({
        id: "map",
        topic: "billing",
        channels: ["email"],
        data: z.string().transform((value) => new Map([["name", value]])),
      }),
      map: (member) => ({
        recipient: member.recipient,
        key: member.subscriptionId,
        data: member.firstName,
      }),
    });
    const { snapshot } = await fixture.snapshots.createSnapshot(campaign, { tenantId: "tenant-1" });
    const page = await fixture.store.listSnapshotMembers(TENANT_SCOPE, snapshot.id, { limit: 1 });
    expect(page.members[0]).toMatchObject({
      state: "mapping-failed",
      failureCode: "engagement-core/campaign-snapshot-payload-invalid",
    });
  });

  it("streams a complete immutable snapshot in bounded chunks and preserves invalid mappings", async () => {
    const members = [...trialMembers(6)];
    members[2] = { ...members[2], invalidData: true };
    members[4] = { ...members[4], throwMapping: true };
    const fixture = createFixture(members);

    const result = await fixture.snapshots.createSnapshot(
      TrialReminder,
      { tenantId: "tenant-1" },
      { chunkSize: 2 },
    );
    fixture.source.membersList = [];
    const page = await fixture.store.listSnapshotMembers(TENANT_SCOPE, result.snapshot.id, {
      limit: 10,
    });

    expect(result).toMatchObject({
      estimatedMemberCount: 6,
      snapshot: { state: "complete", memberCount: 6 },
    });
    expect(fixture.store.largestAppend).toBe(2);
    expect(page.members).toHaveLength(6);
    expect(page.members[2]).toMatchObject({
      state: "mapping-failed",
      failureCode: "engagement-core/message-data-invalid",
    });
    expect(page.members[4]).toEqual({
      snapshotId: result.snapshot.id,
      scope: TENANT_SCOPE,
      ordinal: 4,
      memberKey: "@croco/internal/mapping-failed/4",
      state: "mapping-failed",
      failureCode: "engagement-core/campaign-operation-failed",
    });
    expect(fixture.source.calls).toBe(1);
  });

  it("marks enumeration and tenant-scope failures without publishing partial snapshots", async () => {
    const failedEnumeration = createFixture(trialMembers(3));
    failedEnumeration.source.throwAfter = 1;

    await expect(
      failedEnumeration.snapshots.createSnapshot(
        TrialReminder,
        { tenantId: "tenant-1" },
        { chunkSize: 1 },
      ),
    ).rejects.toThrow(CampaignSnapshotCreationProblem);
    await expect(
      failedEnumeration.store.getSnapshot(TENANT_SCOPE, "snapshot-1"),
    ).resolves.toMatchObject({ state: "failed", memberCount: 1 });

    const foreign = createFixture(trialMembers(1, "tenant-2"));
    await expect(
      foreign.snapshots.createSnapshot(TrialReminder, { tenantId: "tenant-1" }),
    ).rejects.toThrow(CampaignSnapshotCreationProblem);
    await expect(foreign.store.getSnapshot(TENANT_SCOPE, "snapshot-1")).resolves.toMatchObject({
      state: "failed",
      memberCount: 0,
    });
  });

  it("retains invalid mapper identities as visible member failures", async () => {
    const members = [...trialMembers(2)];
    members[0] = { ...members[0], invalidKey: true };
    members[1] = { ...members[1], invalidRecipient: true };
    const fixture = createFixture(members);

    const { snapshot } = await fixture.snapshots.createSnapshot(
      TrialReminder,
      { tenantId: "tenant-1" },
      { chunkSize: 1 },
    );
    const page = await fixture.store.listSnapshotMembers(TENANT_SCOPE, snapshot.id, { limit: 2 });

    expect(snapshot).toMatchObject({ state: "complete", memberCount: 2 });
    expect(page.members).toEqual([
      {
        snapshotId: snapshot.id,
        scope: TENANT_SCOPE,
        ordinal: 0,
        memberKey: "@croco/internal/mapping-failed/0",
        state: "mapping-failed",
        failureCode: "engagement-core/campaign-execution-invalid",
      },
      {
        snapshotId: snapshot.id,
        scope: TENANT_SCOPE,
        ordinal: 1,
        memberKey: "@croco/internal/mapping-failed/1",
        state: "mapping-failed",
        failureCode: "engagement-core/campaign-execution-invalid",
      },
    ]);
  });

  it("fans out with bounded concurrency and exposes queued, suppressed, and failed totals", async () => {
    const fixture = createFixture(trialMembers(5));
    const { snapshot } = await fixture.snapshots.createSnapshot(
      TrialReminder,
      { tenantId: "tenant-1" },
      { chunkSize: 2 },
    );

    await expect(
      fixture.broadcasts.broadcast(TrialReminder, campaignScopeForTenant("tenant-2"), snapshot.id, {
        pageSize: 2,
        concurrency: 2,
      }),
    ).rejects.toMatchObject({ code: "engagement-core/campaign-snapshot-not-found" });
    expect(fixture.sender.commands).toEqual([]);

    await fixture.time.advanceBy(1_000);
    const result = await fixture.broadcasts.broadcast(TrialReminder, TENANT_SCOPE, snapshot.id, {
      pageSize: 2,
      concurrency: 2,
    });

    expect(result.execution).toMatchObject({
      status: "completed",
      createdAt: new Date("2026-09-01T00:00:01.000Z"),
      completedAt: new Date("2026-09-01T00:00:01.000Z"),
    });
    expect(result.progress).toEqual({
      total: 5,
      completed: 5,
      queued: 3,
      suppressed: 1,
      failed: 1,
      skipped: 0,
      pending: 0,
    });
    expect(fixture.sender.maxActive).toBe(2);
    expect(
      fixture.sender.commands.every((command) => command.campaignId === TrialReminder.id),
    ).toBe(true);
    expect(fixture.sender.commands.every((command) => command.key.includes(snapshot.id))).toBe(
      true,
    );
    expect(fixture.source.calls).toBe(1);

    await fixture.broadcasts.execute(result.execution.id);
    expect(fixture.sender.commands).toHaveLength(5);
    expect(fixture.source.calls).toBe(1);
  });

  it("resumes after outcome persistence failure with the same logical send identity", async () => {
    const store = new FailOnceCampaignStore();
    const fixture = createFixture(trialMembers(3), store);
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 2, concurrency: 1, maxAttempts: 2 },
    );

    await expect(fixture.broadcasts.execute(execution.id)).rejects.toThrow(
      "campaign outcome store unavailable",
    );
    await expect(fixture.executionManager.get(execution.id)).resolves.toMatchObject({
      status: "retrying",
    });

    const result = await fixture.broadcasts.execute(execution.id);
    expect(result.progress).toMatchObject({
      total: 3,
      queued: 2,
      suppressed: 1,
      completed: 3,
      pending: 0,
    });
    expect(fixture.sender.logicalExecutionIds.size).toBe(2);
    const repeated = [...fixture.sender.attempts.values()].filter((attempts) => attempts > 1);
    expect(repeated).toEqual([2]);
  });

  it("preserves outcome persistence failures on the first send error", async () => {
    const fixture = createFixture(trialMembers(1), new FailOnceCampaignStore());
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 1, concurrency: 1, maxAttempts: 2 },
    );
    fixture.sender.onSend = async () => {
      throw new Error("provider temporarily unavailable");
    };

    const first = await fixture.broadcasts.execute(execution.id).catch((error: unknown) => error);

    expect(first).toMatchObject({ message: "provider temporarily unavailable" });
    expect(first).toHaveProperty(
      "campaignFailureRecordError",
      expect.objectContaining({ message: "campaign outcome store unavailable" }),
    );
  });

  it("preserves an undefined send rejection after all workers settle", async () => {
    const fixture = createFixture(trialMembers(1));
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 1, concurrency: 1, maxAttempts: 2 },
    );
    fixture.sender.onSend = async () => Promise.reject(undefined);

    let rejected = false;
    try {
      await fixture.broadcasts.execute(execution.id);
    } catch (error) {
      rejected = true;
      expect(error).toBeUndefined();
    }
    expect(rejected).toBe(true);
  });

  it("retries a transient member failure from the same snapshot and send identity", async () => {
    const fixture = createFixture(trialMembers(1));
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 1, concurrency: 1, maxAttempts: 2 },
    );
    let unavailable = true;
    fixture.sender.onSend = async () => {
      if (!unavailable) return;
      unavailable = false;
      throw new Error("provider temporarily unavailable");
    };

    await expect(fixture.broadcasts.execute(execution.id)).rejects.toThrow(
      "provider temporarily unavailable",
    );
    await expect(fixture.executionManager.get(execution.id)).resolves.toMatchObject({
      status: "retrying",
      attempts: 1,
    });
    await expect(
      fixture.store.getMemberOutcome(TENANT_SCOPE, snapshot.id, "subscription-0"),
    ).resolves.toMatchObject({ status: "failed", retryable: true });

    const result = await fixture.broadcasts.execute(execution.id);
    const sendKey = fixture.sender.commands[0]?.key;

    expect(result.execution).toMatchObject({ status: "completed", attempts: 2 });
    expect(result.progress).toEqual({
      total: 1,
      completed: 1,
      queued: 1,
      suppressed: 0,
      failed: 0,
      skipped: 0,
      pending: 0,
    });
    expect(fixture.source.calls).toBe(1);
    expect(sendKey).toBeDefined();
    expect(fixture.sender.commands.map((command) => command.key)).toEqual([sendKey, sendKey]);
    expect(fixture.sender.attempts.get(sendKey as string)).toBe(2);
  });

  it("settles a failed attempt only after in-flight member sends finish", async () => {
    const fixture = createFixture(trialMembers(3));
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 3, concurrency: 2, maxAttempts: 2 },
    );
    let releaseUser1!: () => void;
    const user1Held = new Promise<void>((resolve) => {
      releaseUser1 = resolve;
    });
    let user1Started!: () => void;
    const user1Entered = new Promise<void>((resolve) => {
      user1Started = resolve;
    });
    let failUser0 = true;
    fixture.sender.onSend = async ({ recipientId }) => {
      if (recipientId === "user-1" && failUser0) {
        user1Started();
        await user1Held;
      }
      if (recipientId === "user-0" && failUser0) {
        await user1Entered;
        failUser0 = false;
        throw new Error("provider temporarily unavailable");
      }
    };

    let firstSettled = false;
    const first = fixture.broadcasts
      .execute(execution.id)
      .catch((error: unknown) => error)
      .finally(() => {
        firstSettled = true;
      });
    await user1Entered;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const settledWhileUser1InFlight = firstSettled;
    const sendsBeforeRelease = fixture.sender.commands.map(({ recipientId }) => recipientId);
    releaseUser1();

    await expect(first).resolves.toMatchObject({ message: "provider temporarily unavailable" });
    expect(settledWhileUser1InFlight).toBe(false);
    expect(sendsBeforeRelease).toEqual(["user-0", "user-1"]);
    expect(fixture.sender.active).toBe(0);
    await expect(fixture.executionManager.get(execution.id)).resolves.toMatchObject({
      status: "retrying",
    });
    await fixture.broadcasts.execute(execution.id);
    expect(fixture.sender.commands.map(({ recipientId }) => recipientId)).toEqual([
      "user-0",
      "user-1",
      "user-0",
      "user-2",
    ]);
  });

  it("stops new sends and preserves the first error while outcomes are recorded", async () => {
    let releaseFailure!: () => void;
    const failureHeld = new Promise<void>((resolve) => {
      releaseFailure = resolve;
    });
    let failureRecordStarted!: () => void;
    const failureRecording = new Promise<void>((resolve) => {
      failureRecordStarted = resolve;
    });
    let secondFailureRecorded!: () => void;
    const secondFailureRecording = new Promise<void>((resolve) => {
      secondFailureRecorded = resolve;
    });
    class HeldOutcomeStore extends RecordingCampaignStore {
      override async recordMemberOutcome(
        input: RecordCampaignMemberOutcomeInput,
      ): Promise<CampaignMemberOutcome> {
        if (input.memberKey === "subscription-0" && input.status === "failed") {
          failureRecordStarted();
          await failureHeld;
        }
        const outcome = await super.recordMemberOutcome(input);
        if (input.memberKey === "subscription-1") secondFailureRecorded();
        return outcome;
      }
    }
    const fixture = createFixture(trialMembers(3), new HeldOutcomeStore());
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 3, concurrency: 2, maxAttempts: 2 },
    );
    fixture.sender.onSend = async ({ recipientId }) => {
      if (recipientId === "user-0") throw new Error("first provider failure");
      if (recipientId === "user-1") {
        await failureRecording;
        throw new Error("second provider failure");
      }
    };

    const first = fixture.broadcasts.execute(execution.id).catch((error: unknown) => error);
    await secondFailureRecording;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sendsWhileFailureUnrecorded = fixture.sender.commands.map(
      ({ recipientId }) => recipientId,
    );
    releaseFailure();

    await expect(first).resolves.toMatchObject({ message: "first provider failure" });
    expect(sendsWhileFailureUnrecorded).toEqual(["user-0", "user-1"]);
  });

  it("does not dispatch a claimed member after another send fails", async () => {
    let releaseLookup!: () => void;
    const lookupHeld = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let lookupStarted!: () => void;
    const lookupPending = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    let failureRecorded!: () => void;
    const failureRecording = new Promise<void>((resolve) => {
      failureRecorded = resolve;
    });
    class HeldLookupStore extends RecordingCampaignStore {
      private holdUser1 = true;

      override async getMemberOutcome(
        scope: typeof TENANT_SCOPE,
        snapshotId: string,
        memberKey: string,
      ): Promise<CampaignMemberOutcome | undefined> {
        if (memberKey === "subscription-1" && this.holdUser1) {
          this.holdUser1 = false;
          lookupStarted();
          await lookupHeld;
        }
        return super.getMemberOutcome(scope, snapshotId, memberKey);
      }

      override async recordMemberOutcome(
        input: RecordCampaignMemberOutcomeInput,
      ): Promise<CampaignMemberOutcome> {
        const outcome = await super.recordMemberOutcome(input);
        if (input.memberKey === "subscription-0" && input.status === "failed") failureRecorded();
        return outcome;
      }
    }
    const fixture = createFixture(trialMembers(2), new HeldLookupStore());
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 2, concurrency: 2, maxAttempts: 2 },
    );
    let failUser0 = true;
    fixture.sender.onSend = async ({ recipientId }) => {
      if (recipientId === "user-0" && failUser0) {
        await lookupPending;
        failUser0 = false;
        throw new Error("provider temporarily unavailable");
      }
    };

    const first = fixture.broadcasts.execute(execution.id).catch((error: unknown) => error);
    await failureRecording;
    releaseLookup();
    await expect(first).resolves.toMatchObject({ message: "provider temporarily unavailable" });
    expect(fixture.sender.commands.map(({ recipientId }) => recipientId)).toEqual(["user-0"]);

    await fixture.broadcasts.execute(execution.id);
    expect(fixture.sender.commands.map(({ recipientId }) => recipientId)).toEqual([
      "user-0",
      "user-0",
      "user-1",
    ]);
  });

  it("records concurrent member failures and throws the first error", async () => {
    const fixture = createFixture(trialMembers(3));
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 3, concurrency: 2, maxAttempts: 2 },
    );
    let releaseUser1!: () => void;
    const user1Held = new Promise<void>((resolve) => {
      releaseUser1 = resolve;
    });
    let user1Started!: () => void;
    const user1Entered = new Promise<void>((resolve) => {
      user1Started = resolve;
    });
    fixture.sender.onSend = async ({ recipientId }) => {
      if (recipientId === "user-0") {
        await user1Entered;
        throw new Error("first provider failure");
      }
      if (recipientId === "user-1") {
        user1Started();
        await user1Held;
        throw new Error("second provider failure");
      }
    };

    const first = fixture.broadcasts.execute(execution.id).catch((error: unknown) => error);
    await user1Entered;
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseUser1();

    await expect(first).resolves.toMatchObject({ message: "first provider failure" });
    await expect(
      fixture.store.getMemberOutcome(TENANT_SCOPE, snapshot.id, "subscription-0"),
    ).resolves.toMatchObject({ status: "failed", retryable: true });
    await expect(
      fixture.store.getMemberOutcome(TENANT_SCOPE, snapshot.id, "subscription-1"),
    ).resolves.toMatchObject({ status: "failed", retryable: true });
    expect(fixture.sender.commands.map(({ recipientId }) => recipientId)).toEqual([
      "user-0",
      "user-1",
    ]);
  });

  it("does not resend terminal member failures when retrying an uncheckpointed page", async () => {
    const fixture = createFixture(trialMembers(2));
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 2, concurrency: 1, maxAttempts: 2 },
    );
    let transientFailure = true;
    fixture.sender.onSend = async ({ recipientId }) => {
      if (recipientId === "user-0") {
        throw new CampaignExecutionInvalidProblem("provider rejected the recipient");
      }
      if (transientFailure) {
        transientFailure = false;
        throw new Error("provider temporarily unavailable");
      }
    };

    await expect(fixture.broadcasts.execute(execution.id)).rejects.toThrow(
      "provider temporarily unavailable",
    );
    await expect(
      fixture.store.getMemberOutcome(TENANT_SCOPE, snapshot.id, "subscription-0"),
    ).resolves.toMatchObject({ status: "failed", retryable: false });
    await expect(
      fixture.store.getMemberOutcome(TENANT_SCOPE, snapshot.id, "subscription-1"),
    ).resolves.toMatchObject({ status: "failed", retryable: true });

    const result = await fixture.broadcasts.execute(execution.id);

    expect(result.progress).toMatchObject({ queued: 1, failed: 1, completed: 2, pending: 0 });
    expect(fixture.sender.commands.map(({ recipientId }) => recipientId)).toEqual([
      "user-0",
      "user-1",
      "user-1",
    ]);
    expect(fixture.sender.attempts.get(fixture.sender.commands[0]?.key as string)).toBe(1);
  });

  it("stops undispatched work after cancellation without rolling back accepted sends", async () => {
    const fixture = createFixture(trialMembers(5));
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const execution = await fixture.broadcasts.createExecution(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      { pageSize: 2, concurrency: 1 },
    );
    let cancelled = false;
    fixture.sender.onSend = async () => {
      if (cancelled) return;
      cancelled = true;
      await fixture.broadcasts.cancel(execution.id, "operator requested cancellation");
    };

    const result = await fixture.broadcasts.execute(execution.id);

    expect(result.execution.status).toBe("cancelled");
    expect(result.progress).toEqual({
      total: 5,
      completed: 2,
      queued: 1,
      suppressed: 0,
      failed: 0,
      skipped: 1,
      pending: 3,
    });
    expect(fixture.sender.commands).toHaveLength(1);
  });

  it("publishes one absolute scheduled execution and rejects early execution", async () => {
    const publisher = new RecordingPublisher();
    const fixture = createFixture(trialMembers(1), new RecordingCampaignStore(), publisher);
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const scheduledFor = new Date("2026-09-01T01:00:00.000Z");
    const execution = await fixture.broadcasts.schedule(TrialReminder, TENANT_SCOPE, snapshot.id, {
      scheduledFor,
      pageSize: 1,
      concurrency: 1,
    });

    expect(execution.scheduledFor).toEqual(scheduledFor);
    expect(publisher.publications).toEqual([
      {
        executionId: execution.id,
        scheduledFor,
        idempotencyKey:
          "engagement-campaign:tenant%3Atenant-1:trial-reminder:2026-09-01:trial-ending:snapshot-1",
      },
    ]);
    await expect(
      fixture.broadcasts.schedule(TrialReminder, TENANT_SCOPE, snapshot.id, {
        scheduledFor: new Date("2026-09-01T02:00:00.000Z"),
        pageSize: 1,
        concurrency: 1,
      }),
    ).rejects.toMatchObject({ code: "execution/idempotency-conflict" });
    await expect(fixture.broadcasts.execute(execution.id)).rejects.toThrow(
      CampaignExecutionNotReadyProblem,
    );
  });

  it.each([false, true])(
    "recovers the original schedule after the deadline (first publication accepted: %s)",
    async (accepted) => {
      const publisher = new RecordingPublisher();
      const publish = vi.spyOn(publisher, "publish").mockImplementationOnce(async (publication) => {
        if (accepted) publisher.publications.push(publication);
        throw new Error("publication unavailable");
      });
      const fixture = createFixture(trialMembers(1), new RecordingCampaignStore(), publisher);
      const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
        tenantId: "tenant-1",
      });
      const options = { scheduledFor: new Date("2026-09-01T01:00:00.000Z") };

      await expect(
        fixture.broadcasts.schedule(TrialReminder, TENANT_SCOPE, snapshot.id, options),
      ).rejects.toThrow("publication unavailable");
      const [original] = await fixture.executionManager.list();
      expect(original).toMatchObject({ scheduledFor: options.scheduledFor, status: "pending" });

      await fixture.time.advanceBy(2 * 60 * 60 * 1000);
      const execution = await fixture.broadcasts.schedule(
        TrialReminder,
        TENANT_SCOPE,
        snapshot.id,
        options,
      );

      expect(execution).toEqual(original);
      expect(publish.mock.calls.map(([publication]) => publication)).toEqual([
        {
          executionId: execution.id,
          scheduledFor: options.scheduledFor,
          idempotencyKey: execution.idempotencyKey,
        },
        {
          executionId: execution.id,
          scheduledFor: options.scheduledFor,
          idempotencyKey: execution.idempotencyKey,
        },
      ]);
      for (const publication of publisher.publications) {
        await fixture.broadcasts.execute(publication.executionId);
      }
      expect(await fixture.executionManager.list()).toEqual([
        expect.objectContaining({ id: execution.id, status: "completed", attempts: 1 }),
      ]);
      expect(fixture.sender.commands.map(({ recipientId }) => recipientId)).toEqual(["user-0"]);

      await expect(
        fixture.broadcasts.schedule(TrialReminder, TENANT_SCOPE, snapshot.id, {
          scheduledFor: new Date("2026-09-01T00:30:00.000Z"),
        }),
      ).rejects.toMatchObject({ code: "execution/idempotency-conflict" });
      expect(publish).toHaveBeenCalledTimes(2);
    },
  );

  it("preserves future scheduling for an execution manager without lookup", async () => {
    const publisher = new RecordingPublisher();
    const fixture = createFixture(trialMembers(1), new RecordingCampaignStore(), publisher);
    Object.defineProperty(fixture.executionManager, "findMatching", { value: undefined });
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });
    const options = { scheduledFor: new Date("2026-09-01T01:00:00.000Z") };

    const execution = await fixture.broadcasts.schedule(
      TrialReminder,
      TENANT_SCOPE,
      snapshot.id,
      options,
    );
    await fixture.time.advanceBy(2 * 60 * 60 * 1000);
    await expect(
      fixture.broadcasts.schedule(TrialReminder, TENANT_SCOPE, snapshot.id, options),
    ).rejects.toThrow("scheduledFor must be in the future");
    expect(await fixture.executionManager.list()).toEqual([execution]);
    expect(publisher.publications.map(({ executionId }) => executionId)).toEqual([execution.id]);
  });

  it("does not save or publish a new schedule at or before the current time", async () => {
    const publisher = new RecordingPublisher();
    const fixture = createFixture(trialMembers(1), new RecordingCampaignStore(), publisher);
    const { snapshot } = await fixture.snapshots.createSnapshot(TrialReminder, {
      tenantId: "tenant-1",
    });

    for (const scheduledFor of [fixture.clock(), new Date("2026-08-31T23:59:59.999Z")]) {
      await expect(
        fixture.broadcasts.schedule(TrialReminder, TENANT_SCOPE, snapshot.id, { scheduledFor }),
      ).rejects.toThrow("scheduledFor must be in the future");
    }
    expect(await fixture.executionManager.list()).toEqual([]);
    expect(publisher.publications).toEqual([]);
  });
});
