import {
  defineLiveTopic,
  LiveSubscriptionAbortedProblem,
  LiveSubscriptionInputProblem,
  LiveSubscriptionLimitProblem,
} from "@croco/events-core";
import { describe, expect, it } from "vitest";
import { InMemoryLiveSubscriptions } from "../libs/InMemoryLiveSubscriptions";

type TaskUpdate = { taskId: string; state: "running" | "completed" };
const taskUpdates = defineLiveTopic<TaskUpdate>("task-updates.v1");
const otherTopic = defineLiveTopic<TaskUpdate>("campaign-updates.v1");
const recipient = { tenantId: "studio-a", recipientId: "owner", resourceId: "task-97" };
const otherTenant = { ...recipient, tenantId: "studio-b" };
const otherRecipient = { ...recipient, recipientId: "viewer" };
const otherResource = { ...recipient, resourceId: "task-98" };
const first = {
  eventId: "task-97:running",
  payload: { taskId: "task-97", state: "running" },
} as const;
const second = {
  eventId: "task-97:completed",
  payload: { taskId: "task-97", state: "completed" },
} as const;
const defaults = {
  maxSubscribers: 3,
  maxSubscribersPerRecipient: 2,
  maxPendingPerSubscriber: 2,
  maxHistory: 7,
  maxPayloadBytes: 256,
};

function signal() {
  return new AbortController().signal;
}

describe("InMemoryLiveSubscriptions", () => {
  it("resumes only the same topic, tenant and recipient in publication order", async () => {
    const provider = new InMemoryLiveSubscriptions({ ...defaults, maxPendingPerSubscriber: 3 });
    const start = provider.publish(taskUpdates, recipient, first);
    provider.publish(taskUpdates, otherTenant, second);
    provider.publish(taskUpdates, otherRecipient, second);
    provider.publish(taskUpdates, otherResource, second);
    provider.publish(otherTopic, recipient, second);
    const next = provider.publish(taskUpdates, recipient, second);

    for (const [topic, audience] of [
      [taskUpdates, otherTenant],
      [taskUpdates, otherRecipient],
      [taskUpdates, otherResource],
      [otherTopic, recipient],
    ] as const) {
      expect(() =>
        provider.subscribe(topic, audience, { signal: signal(), after: start.cursor }),
      ).toThrow(expect.objectContaining({ reason: "resume-unavailable" }));
    }
    const later = {
      eventId: "task-97:retrying",
      payload: { taskId: "task-97", state: "running" },
    } as const;
    const retained = provider.publish(taskUpdates, recipient, later);
    const reader = provider
      .subscribe(taskUpdates, recipient, { signal: signal(), after: start.cursor })
      .getReader();
    const final = {
      eventId: "task-97:finally-completed",
      payload: { taskId: "task-97", state: "completed" },
    } as const;
    const live = provider.publish(taskUpdates, recipient, final);
    expect(await reader.read()).toEqual({ done: false, value: { ...second, cursor: next.cursor } });
    expect(await reader.read()).toEqual({
      done: false,
      value: { ...later, cursor: retained.cursor },
    });
    expect(await reader.read()).toEqual({ done: false, value: { ...final, cursor: live.cursor } });
    await reader.cancel();
  });

  it("deduplicates retained events and reports invalidated cursors after eviction or restart", async () => {
    const provider = new InMemoryLiveSubscriptions({ ...defaults, maxHistory: 1 });
    const afterRestart = new InMemoryLiveSubscriptions(defaults);
    const subscriber = provider.subscribe(taskUpdates, recipient, { signal: signal() }).getReader();
    const published = provider.publish(taskUpdates, recipient, first);
    expect(provider.publish(taskUpdates, recipient, first)).toEqual({
      status: "duplicate",
      cursor: published.cursor,
    });
    expect(() =>
      provider.publish(taskUpdates, recipient, { ...first, payload: second.payload }),
    ).toThrow(expect.objectContaining({ reason: "event-conflict" }));
    const next = provider.publish(taskUpdates, recipient, second);
    expect((await subscriber.read()).value).toEqual({ ...first, cursor: published.cursor });
    expect((await subscriber.read()).value).toEqual({ ...second, cursor: next.cursor });
    await subscriber.cancel();
    for (const instance of [provider, afterRestart]) {
      expect(() =>
        instance.subscribe(taskUpdates, recipient, { signal: signal(), after: published.cursor }),
      ).toThrow(expect.objectContaining({ reason: "resume-unavailable" }));
    }
  });

  it("disconnects only a slow subscriber and allows another connection to use its slot", async () => {
    const provider = new InMemoryLiveSubscriptions({
      ...defaults,
      maxSubscribers: 2,
      maxPendingPerSubscriber: 1,
    });
    const slow = provider.subscribe(taskUpdates, recipient, { signal: signal() }).getReader();
    const fast = provider.subscribe(taskUpdates, recipient, { signal: signal() }).getReader();
    expect(() => provider.subscribe(taskUpdates, recipient, { signal: signal() })).toThrow(
      LiveSubscriptionLimitProblem,
    );

    provider.publish(taskUpdates, recipient, first);
    expect((await fast.read()).value).toMatchObject(first);
    provider.publish(taskUpdates, recipient, second);
    expect((await fast.read()).value).toMatchObject(second);
    await expect(slow.read()).rejects.toMatchObject({ reason: "slow-consumer" });

    await provider.subscribe(taskUpdates, recipient, { signal: signal() }).cancel();
    await fast.cancel();
  });

  it("shares a recipient quota across tasks and topics while admitting other recipients", async () => {
    const provider = new InMemoryLiveSubscriptions({ ...defaults, maxSubscribersPerRecipient: 1 });
    const owner = provider.subscribe(taskUpdates, recipient, { signal: signal() });
    expect(() => provider.subscribe(otherTopic, otherResource, { signal: signal() })).toThrow(
      LiveSubscriptionLimitProblem,
    );
    const tenant = provider.subscribe(taskUpdates, otherTenant, { signal: signal() });
    const viewer = provider.subscribe(taskUpdates, otherRecipient, { signal: signal() });
    await owner.cancel();
    await provider.subscribe(otherTopic, otherResource, { signal: signal() }).cancel();
    await tenant.cancel();
    await viewer.cancel();
  });

  it("drops pending delivery on revocation and declines already ended authority", async () => {
    const provider = new InMemoryLiveSubscriptions(defaults);
    const authorization = new AbortController();
    const queued = provider
      .subscribe(taskUpdates, recipient, { signal: authorization.signal })
      .getReader();
    provider.publish(taskUpdates, recipient, first);
    const idle = provider
      .subscribe(taskUpdates, recipient, { signal: authorization.signal })
      .getReader();
    const pending = idle.read();
    authorization.abort();
    await expect(pending).rejects.toBeInstanceOf(LiveSubscriptionAbortedProblem);
    await expect(queued.read()).rejects.toBeInstanceOf(LiveSubscriptionAbortedProblem);
    expect(() =>
      provider.subscribe(taskUpdates, recipient, { signal: authorization.signal }),
    ).toThrow(LiveSubscriptionAbortedProblem);
  });

  it("blocks publication by an earlier abort listener while a read is pending", async () => {
    const provider = new InMemoryLiveSubscriptions(defaults);
    const authorization = new AbortController();
    authorization.signal.addEventListener("abort", () =>
      provider.publish(taskUpdates, recipient, first),
    );
    const subscriber = provider
      .subscribe(taskUpdates, recipient, { signal: authorization.signal })
      .getReader();
    const pending = subscriber.read();
    authorization.abort();
    await expect(pending).rejects.toBeInstanceOf(LiveSubscriptionAbortedProblem);
  });

  it("rejects revocation while resolving the subscription address without consuming a slot", async () => {
    const provider = new InMemoryLiveSubscriptions({
      ...defaults,
      maxSubscribers: 1,
      maxSubscribersPerRecipient: 1,
    });
    const authorization = new AbortController();
    const audience = {
      ...recipient,
      get recipientId() {
        authorization.abort();
        return recipient.recipientId;
      },
    };
    expect(() =>
      provider.subscribe(taskUpdates, audience, { signal: authorization.signal }),
    ).toThrow(LiveSubscriptionAbortedProblem);
    await provider.subscribe(taskUpdates, recipient, { signal: signal() }).cancel();
  });

  it("discards queued updates even when another listener stops the abort event", async () => {
    const provider = new InMemoryLiveSubscriptions(defaults);
    const authorization = new AbortController();
    authorization.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
    const subscription = provider.subscribe(taskUpdates, recipient, {
      signal: authorization.signal,
    });
    provider.publish(taskUpdates, recipient, first);
    authorization.abort();
    await expect(subscription.getReader().read()).rejects.toBeInstanceOf(
      LiveSubscriptionAbortedProblem,
    );
  });

  it("rejects typed state that would disappear from a JSON snapshot", () => {
    const provider = new InMemoryLiveSubscriptions(defaults);
    const updates = defineLiveTopic<{ state: string }>("task-state.v1");
    class Update {
      get state(): string {
        return "completed";
      }
    }
    const hidden = { state: "running" };
    Object.defineProperty(hidden, "state", { enumerable: false });
    for (const payload of [new Update(), hidden]) {
      expect(() => provider.publish(updates, recipient, { eventId: "event", payload })).toThrow(
        LiveSubscriptionInputProblem,
      );
    }
  });

  it("rejects sparse arrays and custom serializers before retaining a typed update", () => {
    const provider = new InMemoryLiveSubscriptions(defaults);
    const states = defineLiveTopic<{ states: string[] }>("task-states.v1");
    const statesWithHole: string[] = [];
    statesWithHole.length = 1;
    const sparse = { states: statesWithHole };
    const custom = { states: ["running"], toJSON: () => ({ states: [null] }) };
    for (const payload of [sparse, custom]) {
      expect(() => provider.publish(states, recipient, { eventId: "event", payload })).toThrow(
        LiveSubscriptionInputProblem,
      );
    }
    expect(
      provider.publish(states, recipient, { eventId: "event", payload: { states: ["running"] } })
        .status,
    ).toBe("published");
  });

  it("rejects oversized payloads without recording them and snapshots published values", async () => {
    const provider = new InMemoryLiveSubscriptions({ ...defaults, maxPayloadBytes: 64 });
    const subscriber = provider.subscribe(taskUpdates, recipient, { signal: signal() }).getReader();
    const payload: TaskUpdate = { taskId: "너".repeat(15), state: "running" };
    expect(() =>
      provider.publish(taskUpdates, recipient, { eventId: first.eventId, payload }),
    ).toThrow(LiveSubscriptionInputProblem);
    const progress = defineLiveTopic<{ percent: number }>("task-progress.v1");
    expect(() =>
      provider.publish(progress, recipient, {
        eventId: "task-97:percent",
        payload: { percent: NaN },
      }),
    ).toThrow(LiveSubscriptionInputProblem);
    payload.taskId = "task-97";
    const published = provider.publish(taskUpdates, recipient, { eventId: first.eventId, payload });
    payload.state = "completed";
    expect((await subscriber.read()).value).toEqual({ ...first, cursor: published.cursor });
    await subscriber.cancel();
  });
});
