import { Problem, ProblemCategory } from "@croco/problems-core";

const liveTopicPayload: unique symbol = Symbol("live-topic-payload");

export type LivePayload =
  | null
  | boolean
  | number
  | string
  | readonly LivePayload[]
  | { readonly [key: string]: LivePayload };

/** Reuse one declaration per versioned topic across an application's publishers and subscribers. */
export type LiveTopic<Payload extends LivePayload> = {
  readonly id: string;
  readonly [liveTopicPayload]: (value: Payload) => Payload;
};

export function defineLiveTopic<Payload extends LivePayload>(id: string): LiveTopic<Payload> {
  if (!/^[a-z][a-z0-9._-]{0,127}$/.test(id)) {
    throw new LiveSubscriptionInputProblem();
  }
  return Object.freeze({ id, [liveTopicPayload]: (value: Payload) => value });
}

/** A delivery address resolved by the application from trusted tenant, recipient and resource state. */
export type LiveAudience = {
  readonly tenantId: string;
  readonly recipientId: string;
  readonly resourceId: string;
};

export type LivePublication<Payload extends LivePayload> = {
  /** Stable identity of this update within a topic and audience. */
  readonly eventId: string;
  readonly payload: Payload;
};

export type LiveUpdate<Payload extends LivePayload> = LivePublication<Payload> & {
  /** Opaque position that the client may send back after consuming this update. */
  readonly cursor: string;
};

export type LivePublishResult = {
  readonly status: "published" | "duplicate";
  readonly cursor: string;
};

export type LiveSubscriptionOptions = {
  /** Start immediately after this cursor. Omit it to receive only new updates. */
  readonly after?: string;
  /** Ends delivery when the connection closes, the session expires, or permission is revoked. */
  readonly signal: AbortSignal;
};

export interface LiveSubscriptionProvider {
  publish<Payload extends LivePayload>(
    topic: LiveTopic<Payload>,
    audience: LiveAudience,
    update: LivePublication<NoInfer<Payload>>,
  ): LivePublishResult | Promise<LivePublishResult>;

  /** The caller authenticates and authorizes the audience before calling, including on resume. */
  subscribe<Payload extends LivePayload>(
    topic: LiveTopic<Payload>,
    audience: LiveAudience,
    options: LiveSubscriptionOptions,
  ): AsyncIterable<LiveUpdate<Payload>> | Promise<AsyncIterable<LiveUpdate<Payload>>>;
}

export class LiveSubscriptionInputProblem extends Problem {
  readonly code = "events-core/live-subscription-input-invalid";
  readonly category = ProblemCategory.BadRequest;

  constructor() {
    super(undefined, undefined, "Provide valid subscription identifiers, limits and JSON payload.");
  }
}

const conflicts = {
  "event-conflict": "An update with that event ID already has another payload.",
  "resume-unavailable": "Read current state and reconnect without the old cursor.",
  "slow-consumer": "The live subscriber fell behind. Reconnect from the last consumed cursor.",
} as const;

export type LiveSubscriptionConflict = keyof typeof conflicts;

export class LiveSubscriptionConflictProblem extends Problem {
  readonly code = "events-core/live-subscription-conflict";
  readonly category = ProblemCategory.Conflict;

  constructor(readonly reason: LiveSubscriptionConflict) {
    super(undefined, undefined, conflicts[reason], { extensions: { reason } });
  }
}

export class LiveSubscriptionLimitProblem extends Problem {
  readonly code = "events-core/live-subscription-limit";
  readonly category = ProblemCategory.TooManyRequests;

  constructor() {
    super(undefined, undefined, "The live subscription limit is reached.");
  }
}

export class LiveSubscriptionAbortedProblem extends Problem {
  readonly code = "events-core/live-subscription-aborted";
  readonly category = ProblemCategory.Forbidden;

  constructor() {
    super(undefined, undefined, "The live subscription has ended.");
  }
}
