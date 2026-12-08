import { describe, expect, it, vi } from "vitest";
import { CloudflareQueueTaskDispatcher } from "../queue";

describe("CloudflareQueueTaskDispatcher", () => {
  it.each([
    { binding: "private-binding", tenantId: "tenant" },
    { binding: { send: vi.fn() }, tenantId: "tenant" },
    { binding: { send: vi.fn(), sendBatch: vi.fn() }, tenantId: "" },
  ])("requires a native producer binding and tenant", ({ binding, tenantId }) => {
    expect(
      () =>
        new CloudflareQueueTaskDispatcher({
          env: { TASKS: binding },
          binding: "TASKS",
          tenantId,
        }),
    ).toThrow(expect.objectContaining({ code: "CLOUDFLARE_TASK_QUEUE_BINDING_INVALID" }));
  });

  it("confirms acceptance only after native send resolves and redacts a rejected send", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("private-provider-cause"))
      .mockResolvedValueOnce(undefined);
    const dispatcher = new CloudflareQueueTaskDispatcher({
      env: { TASKS: { send, sendBatch: vi.fn() } },
      binding: "TASKS",
      tenantId: "trusted-tenant",
    });
    const unconfirmed = dispatcher.execute("reports", null, { idempotencyKey: "logical-run" });
    await expect(unconfirmed).rejects.toMatchObject({
      code: "CLOUDFLARE_TASK_QUEUE_PUBLISH_UNCONFIRMED",
      detail: "Queue acceptance could not be confirmed. Inspect delivery before retrying.",
      extensions: { dispatchId: expect.any(String), outcome: "unknown", retryable: false },
    });
    const [unconfirmedBody] = send.mock.lastCall ?? [];
    const { dispatchId } = JSON.parse(unconfirmedBody as string) as { dispatchId: string };
    await expect(unconfirmed).rejects.toMatchObject({ extensions: { dispatchId } });
    const { messageId } = await dispatcher.execute("reports", null, {
      idempotencyKey: "logical-run",
      delay: 4,
    });
    const [body, options] = send.mock.lastCall ?? [];
    expect(JSON.parse(body as string)).toEqual({
      version: 1,
      tenantId: "trusted-tenant",
      taskId: "reports",
      dispatchId: messageId,
      idempotencyKey: "logical-run",
      payload: null,
    });
    expect(options).toEqual({ contentType: "text", delaySeconds: 4 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("reserves the documented Cloudflare message budget before sending", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const dispatcher = new CloudflareQueueTaskDispatcher({
      env: { TASKS: { send, sendBatch: vi.fn() } },
      binding: "TASKS",
      tenantId: "tenant",
    });
    const emptyEnvelope = JSON.stringify({
      version: 1,
      tenantId: "tenant",
      taskId: "reports",
      dispatchId: "11111111-1111-4111-8111-111111111111",
      payload: "",
    });
    const payload = "a".repeat(128_000 - 100 - Buffer.byteLength(emptyEnvelope));
    await expect(dispatcher.execute("reports", payload)).resolves.toHaveProperty("messageId");
    expect(Buffer.byteLength(send.mock.lastCall?.[0] as string)).toBe(127_900);
    await expect(dispatcher.execute("reports", payload + "a")).rejects.toMatchObject({
      code: "CLOUDFLARE_TASK_DISPATCH_INVALID",
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    { payload: undefined, options: {} },
    { payload: "한".repeat(45_000), options: {} },
    { payload: null, options: { delay: 86_401 } },
    { payload: null, options: { headers: { authorization: "private-header" } } },
  ])("rejects unsupported messages before native publication", async ({ payload, options }) => {
    const send = vi.fn();
    const dispatcher = new CloudflareQueueTaskDispatcher({
      env: { TASKS: { send, sendBatch: vi.fn() } },
      binding: "TASKS",
      tenantId: "tenant",
    });
    await expect(dispatcher.execute("reports", payload, options)).rejects.toMatchObject({
      code: "CLOUDFLARE_TASK_DISPATCH_INVALID",
    });
    expect(send).not.toHaveBeenCalled();
  });
});
