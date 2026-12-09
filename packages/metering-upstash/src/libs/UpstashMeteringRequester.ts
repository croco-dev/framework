import { setTimeout } from "node:timers/promises";
import { Redis } from "@upstash/redis";
import {
  createUpstashRestResponseProblem,
  MissingUpstashMeteringConfigProblem,
} from "./problems/UpstashMeteringProblems";
import type { Requester, UpstashRequest, UpstashResponse } from "@upstash/redis";

export class StatusPreservingUpstashRedis extends Redis {
  constructor(url: string, token: string) {
    super(new UpstashMeteringRequester(url, token));
    // The SDK's requester overload does not accept command options.
    this.opts = { automaticDeserialization: false };
    return this.autoPipeline();
  }
}

class UpstashMeteringRequester implements Requester {
  upstashSyncToken = "";
  private readonly baseUrl: string;

  constructor(
    url: string,
    private readonly token: string,
  ) {
    if (!/^https?:\/\/[^\s#$./?].\S*$/.test(url)) {
      throw new MissingUpstashMeteringConfigProblem("UPSTASH_REDIS_REST_URL");
    }
    this.baseUrl = url.replace(/\/$/, "");
  }

  async request<T>(request: UpstashRequest): Promise<UpstashResponse<T>> {
    const url = [this.baseUrl, ...(request.path ?? [])].join("/");
    const response = await fetchRedis(url, {
      method: "POST",
      cache: "no-store",
      keepalive: true,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.token}`,
        "Upstash-Encoding": "base64",
        "Upstash-Sync-Token": this.upstashSyncToken,
        ...request.headers,
      },
      body: JSON.stringify(request.body),
      signal: request.signal,
    });

    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw createUpstashRestResponseProblem(`HTTP ${response.status}`, response.status);
    }
    this.upstashSyncToken = response.headers.get("upstash-sync-token") ?? "";

    const body = await response.text();
    let payload: UpstashResponse<T> | UpstashResponse<T>[];
    try {
      payload = JSON.parse(body) as typeof payload;
    } catch {
      throw createUpstashRestResponseProblem("Upstash Redis returned invalid JSON");
    }

    // Upstash pipelines return an array even though Requester declares a single envelope.
    if (Array.isArray(payload)) {
      return payload.map(decodeEnvelope) as unknown as UpstashResponse<T>;
    }
    return decodeEnvelope(payload);
  }
}

async function fetchRedis(url: string, init: RequestInit): Promise<Response> {
  // Match the prior Upstash SDK backoff for rejected fetches. HTTP responses are handled once.
  for (let retry = 0; ; retry++) {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (retry === 5 || init.signal?.aborted) {
        throw error;
      }
      await setTimeout(Math.exp(retry) * 50);
    }
  }
}

function decodeEnvelope<T>({ result, error }: UpstashResponse<T>): UpstashResponse<T> {
  const decoded =
    typeof result === "object" && !Array.isArray(result) ? null : decodeRedisResult(result);
  return { result: decoded as T, error };
}

function decodeRedisResult(result: unknown): unknown {
  if (Array.isArray(result)) {
    return result.map(decodeRedisResult);
  }
  if (typeof result !== "string" || result === "OK") {
    return result;
  }
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(result), (byte) => byte.charCodeAt(0)));
  } catch {
    return result;
  }
}
