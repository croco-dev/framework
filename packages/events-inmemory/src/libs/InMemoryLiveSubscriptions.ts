import {
  LiveSubscriptionAbortedProblem,
  LiveSubscriptionConflictProblem,
  LiveSubscriptionInputProblem,
  LiveSubscriptionLimitProblem,
} from "@croco/events-core";
import type {
  LiveAudience,
  LivePayload,
  LivePublication,
  LivePublishResult,
  LiveSubscriptionOptions,
  LiveSubscriptionProvider,
  LiveTopic,
  LiveUpdate,
} from "@croco/events-core";

export type InMemoryLiveSubscriptionsOptions = {
  readonly maxSubscribers: number;
  readonly maxSubscribersPerRecipient: number;
  readonly maxPendingPerSubscriber: number;
  readonly maxHistory: number;
  readonly maxPayloadBytes: number;
};

type StreamAddress = LiveAudience & { readonly topic: object };
type StoredUpdate = StreamAddress & {
  readonly eventId: string;
  readonly cursor: string;
  readonly json: string;
};
type Subscriber = {
  readonly address: StreamAddress;
  readonly send: (update: StoredUpdate) => void;
};

function sameRecipient(left: LiveAudience, right: LiveAudience): boolean {
  return left.tenantId === right.tenantId && left.recipientId === right.recipientId;
}

function sameAddress(left: StreamAddress, right: StreamAddress): boolean {
  return (
    left.topic === right.topic && sameRecipient(left, right) && left.resourceId === right.resourceId
  );
}

function validateIdentifier(id: string): void {
  if (typeof id !== "string" || id.length === 0 || id.length > 256) {
    throw new LiveSubscriptionInputProblem();
  }
}

function resolveAddress(topic: object, audience: LiveAudience): StreamAddress {
  const { tenantId, recipientId, resourceId } = audience;
  validateIdentifier(tenantId);
  validateIdentifier(recipientId);
  validateIdentifier(resourceId);
  return { topic, tenantId, recipientId, resourceId };
}

function validateLimit(limit: number, max: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new LiveSubscriptionInputProblem();
  }
}

function snapshotProperty(
  descriptor: PropertyDescriptor | undefined,
  ancestors: WeakSet<object>,
): LivePayload {
  if (!descriptor?.enumerable || !("value" in descriptor)) {
    throw new LiveSubscriptionInputProblem();
  }
  return snapshotPayload(descriptor.value, ancestors);
}

function snapshotPayload(value: unknown, ancestors: WeakSet<object>): LivePayload {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value !== "object" || ancestors.has(value)) {
    throw new LiveSubscriptionInputProblem();
  }

  ancestors.add(value);
  try {
    const prototype = Object.getPrototypeOf(value);
    const keys = Reflect.ownKeys(value);
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype || keys.length !== value.length + 1) {
        throw new LiveSubscriptionInputProblem();
      }
      return Array.from({ length: value.length }, (_, index) =>
        snapshotProperty(Object.getOwnPropertyDescriptor(value, String(index)), ancestors),
      );
    }
    if (prototype !== Object.prototype && prototype !== null) {
      throw new LiveSubscriptionInputProblem();
    }
    const copy = Object.create(null) as Record<string, LivePayload>;
    for (const key of keys) {
      if (typeof key !== "string") throw new LiveSubscriptionInputProblem();
      copy[key] = snapshotProperty(Object.getOwnPropertyDescriptor(value, key), ancestors);
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

function encodePayload(payload: LivePayload, maxPayloadBytes: number): string {
  let json: string;
  try {
    json = JSON.stringify(snapshotPayload(payload, new WeakSet()));
  } catch {
    throw new LiveSubscriptionInputProblem();
  }
  if (new TextEncoder().encode(json).byteLength > maxPayloadBytes) {
    throw new LiveSubscriptionInputProblem();
  }
  return json;
}

/** An application-owned, process-local provider with bounded, best-effort replay. */
export class InMemoryLiveSubscriptions implements LiveSubscriptionProvider {
  private readonly subscribers = new Set<Subscriber>();
  private readonly history: StoredUpdate[] = [];
  private readonly limits: InMemoryLiveSubscriptionsOptions;

  constructor(options: InMemoryLiveSubscriptionsOptions) {
    const limits = { ...options };
    validateLimit(limits.maxSubscribers, 10_000);
    validateLimit(limits.maxSubscribersPerRecipient, limits.maxSubscribers);
    validateLimit(limits.maxPendingPerSubscriber, 256);
    validateLimit(limits.maxHistory, 10_000);
    validateLimit(limits.maxPayloadBytes, 64 * 1024);
    this.limits = limits;
  }

  publish<Payload extends LivePayload>(
    topic: LiveTopic<Payload>,
    audience: LiveAudience,
    update: LivePublication<NoInfer<Payload>>,
  ): LivePublishResult {
    const address = resolveAddress(topic, audience);
    const { eventId, payload } = update;
    validateIdentifier(eventId);
    const json = encodePayload(payload, this.limits.maxPayloadBytes);

    const previous = this.history.find(
      (event) => event.eventId === eventId && sameAddress(event, address),
    );
    if (previous) {
      if (previous.json !== json) throw new LiveSubscriptionConflictProblem("event-conflict");
      return { status: "duplicate", cursor: previous.cursor };
    }

    const event: StoredUpdate = { ...address, eventId, json, cursor: crypto.randomUUID() };
    this.history.push(event);
    if (this.history.length > this.limits.maxHistory) this.history.shift();
    for (const subscriber of this.subscribers) {
      if (sameAddress(subscriber.address, event)) subscriber.send(event);
    }
    return { status: "published", cursor: event.cursor };
  }

  subscribe<Payload extends LivePayload>(
    topic: LiveTopic<Payload>,
    audience: LiveAudience,
    { signal: authorization, after }: LiveSubscriptionOptions,
  ): ReadableStream<LiveUpdate<Payload>> {
    const address = resolveAddress(topic, audience);
    const signal = AbortSignal.any([authorization]);
    if (signal.aborted) throw new LiveSubscriptionAbortedProblem();
    if (this.subscribers.size >= this.limits.maxSubscribers || this.recipientAtCapacity(address)) {
      throw new LiveSubscriptionLimitProblem();
    }
    const replay = this.readReplay(address, after);

    const unsubscribe = () => {
      this.subscribers.delete(subscriber);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => terminate(new LiveSubscriptionAbortedProblem());
    const terminate = (
      problem: LiveSubscriptionConflictProblem | LiveSubscriptionAbortedProblem,
    ) => {
      unsubscribe();
      controller.error(problem);
    };
    const subscriber: Subscriber = {
      address,
      send: ({ eventId, cursor, json }) => {
        if (signal.aborted) {
          abort();
          return;
        }
        if (controller.desiredSize === 0) {
          terminate(new LiveSubscriptionConflictProblem("slow-consumer"));
          return;
        }
        // The same topic declaration determines both the publisher's and subscriber's payload type.
        controller.enqueue({ eventId, cursor, payload: JSON.parse(json) as Payload });
      },
    };
    let controller: ReadableStreamDefaultController<LiveUpdate<Payload>>;
    return new ReadableStream(
      {
        start: (streamController) => {
          controller = streamController;
          this.subscribers.add(subscriber);
          signal.addEventListener("abort", abort, { once: true });
          for (const update of replay) subscriber.send(update);
        },
        cancel: unsubscribe,
      },
      { highWaterMark: this.limits.maxPendingPerSubscriber },
    );
  }

  private recipientAtCapacity(audience: LiveAudience): boolean {
    let active = 0;
    for (const { address } of this.subscribers) {
      if (sameRecipient(audience, address) && ++active >= this.limits.maxSubscribersPerRecipient) {
        return true;
      }
    }
    return false;
  }

  private readReplay(address: StreamAddress, after: string | undefined): StoredUpdate[] {
    if (after === undefined) return [];
    const index = this.history.findIndex(
      (event) => event.cursor === after && sameAddress(event, address),
    );
    if (index < 0) throw new LiveSubscriptionConflictProblem("resume-unavailable");
    const replay = this.history.slice(index + 1).filter((event) => sameAddress(event, address));
    if (replay.length > this.limits.maxPendingPerSubscriber) {
      throw new LiveSubscriptionConflictProblem("resume-unavailable");
    }
    return replay;
  }
}
