export type QueueTaskEnvelope = {
  readonly version: 1;
  readonly tenantId: string;
  readonly taskId: string;
  readonly dispatchId: string;
  readonly idempotencyKey?: string;
  readonly payload: unknown;
};

// Cloudflare's 128,000-byte limit includes approximately 100 bytes of native metadata.
const MAX_QUEUE_BODY_BYTES = 127_900;
const dispatchIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();

export function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function readEnvelope(body: unknown, tenantId: string): QueueTaskEnvelope | undefined {
  if (typeof body !== "string" || encoder.encode(body).byteLength > MAX_QUEUE_BODY_BYTES) {
    return undefined;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return undefined;
  const value = decoded as Record<string, unknown>;
  if (
    value.version !== 1 ||
    value.tenantId !== tenantId ||
    !nonEmpty(value.taskId) ||
    typeof value.dispatchId !== "string" ||
    !dispatchIdPattern.test(value.dispatchId) ||
    !Object.hasOwn(value, "payload") ||
    (value.idempotencyKey !== undefined && !nonEmpty(value.idempotencyKey)) ||
    Object.keys(value).some(
      (key) =>
        !["version", "tenantId", "taskId", "dispatchId", "idempotencyKey", "payload"].includes(key),
    )
  ) {
    return undefined;
  }
  return value as QueueTaskEnvelope;
}
