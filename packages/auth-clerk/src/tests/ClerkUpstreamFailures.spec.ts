import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClerkAuthProvider } from "../libs/ClerkAuthProvider";
import { ClerkUserService } from "../libs/ClerkUserService";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials = { secretKey: "sk_test_upstream_fixture" };
const provider = new ClerkAuthProvider(credentials);
const users = new ClerkUserService(credentials);

function requestWithToken(kid: string, expiresIn = 60, invalidSignature = false) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "RS256", typ: "JWT", kid })}.${encode({
    sub: "user_fixture",
    iat: now - 120,
    exp: now + expiresIn,
  })}`;
  const signature = sign("RSA-SHA256", Buffer.from(body), privateKey);
  const token = `${body}.${invalidSignature ? "aaaa" : signature.toString("base64url")}`;
  return { headers: new Headers({ Authorization: `Bearer ${token}` }) };
}

function connectionFailure() {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" }),
  });
}

function interruptedResponse() {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/json" } });
}

describe("Clerk failures through the actual SDK", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([408, 429, 500, 503])("reports JWKS HTTP %i with retry evidence", async (status) => {
    const fetch = vi.fn(async () => Response.json({ errors: [] }, { status }));
    vi.stubGlobal("fetch", fetch);

    await Promise.all([
      expect(provider.authenticate(requestWithToken(`remote-${status}`))).rejects.toMatchObject({
        code: "auth-clerk/token-verification-upstream-failed",
        status: 500,
        extensions: { retryable: true, upstreamStatus: status },
      }),
      vi.runAllTimersAsync(),
    ]);
    expect(fetch).toHaveBeenCalledWith("https://api.clerk.com/v1/jwks", expect.anything());
  });

  it.each([
    ["Node connection failure", () => Promise.reject(connectionFailure())],
    ["interrupted response body", async () => interruptedResponse()],
    ["workerd connection failure", () => Promise.reject(new Error("Network connection lost."))],
    ["unexpected JSON error envelope", async () => Response.json({ errors: {} }, { status: 503 })],
    ["invalid JSON error entry", async () => Response.json({ errors: [null] }, { status: 503 })],
    ["empty key set", async () => Response.json({ keys: [] })],
    ["malformed key set", async () => Response.json({ keys: { length: 1 } })],
  ] as const)("reports a JWKS %s as retryable", async (failure, fetch) => {
    vi.stubGlobal("fetch", vi.fn(fetch));

    await Promise.all([
      expect(provider.authenticate(requestWithToken(failure))).rejects.toMatchObject({
        code: "auth-clerk/token-verification-upstream-failed",
        status: 500,
        extensions: { retryable: true },
      }),
      vi.runAllTimersAsync(),
    ]);
  });

  it("does not retry a rejected Clerk secret key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            errors: [{ code: "clerk_key_invalid", message: "fixture-private-upstream-detail" }],
          },
          { status: 401 },
        ),
      ),
    );

    await Promise.all([
      expect(provider.authenticate(requestWithToken("remote-invalid-key"))).rejects.toMatchObject({
        code: "auth-clerk/token-verification-failed",
        detail: "Clerk token verification failed",
        status: 401,
        extensions: { retryable: false },
      }),
      vi.runAllTimersAsync(),
    ]);
  });

  it("reports an unreadable JWKS response without exposing its body", async () => {
    const body = "<html>confidential-fixture</html>";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 502 })),
    );

    const verification = provider
      .authenticate(requestWithToken("remote-html"))
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const problem = await verification;
    expect(problem).toMatchObject({
      code: "auth-clerk/token-verification-upstream-failed",
      status: 500,
      extensions: { retryable: true },
    });
    expect(JSON.stringify(problem)).not.toContain("confidential-fixture");
  });

  it.each([
    ["expired", -90, false],
    ["wrong-signature", 60, true],
  ])("returns 401 for a %s token with working JWKS", async (kid, expiresIn, invalidSignature) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
        }),
      ),
    );

    await expect(
      provider.authenticate(requestWithToken(kid, expiresIn, invalidSignature)),
    ).rejects.toMatchObject({
      code: "auth-clerk/token-verification-failed",
      status: 401,
      extensions: { retryable: false },
    });
  });

  it("rejects an invalid JWT before calling JWKS", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const invalidJson = Buffer.from("timeout fixture").toString("base64url");

    await expect(
      provider.authenticate({
        headers: new Headers({ Authorization: `Bearer ${invalidJson}.eA.eA` }),
      }),
    ).rejects.toMatchObject({
      code: "auth-clerk/token-verification-failed",
      status: 401,
      extensions: { retryable: false },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["users.getUser", () => users.getUser("user_fixture"), true],
    ["users.getUserList", () => users.getUserList(), true],
    ["users.deleteUser", () => users.deleteUser("user_fixture"), false],
  ] as const)(
    "reports a Backend API connection failure for %s",
    async (operation, execute, retryable) => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(connectionFailure()));

      await expect(execute()).rejects.toMatchObject({
        code: "auth-clerk/external-service-error",
        extensions: { operation, retryable },
      });
    },
  );

  it("returns 401 when usable JWKS lacks the requested signing key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          keys: [
            { ...publicKey.export({ format: "jwk" }), kid: "known-key", alg: "RS256", use: "sig" },
          ],
        }),
      ),
    );

    await expect(provider.authenticate(requestWithToken("unknown-key"))).rejects.toMatchObject({
      code: "auth-clerk/token-verification-failed",
      status: 401,
      extensions: { retryable: false },
    });
  });

  it("marks an interrupted Backend API response body as retryable for a read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => interruptedResponse()),
    );

    await expect(users.getUser("user_fixture")).rejects.toMatchObject({
      code: "auth-clerk/external-service-error",
      extensions: { retryable: true },
    });
  });

  it.each([
    [403, false],
    [503, true],
  ])("retains the Backend API HTTP %i classification", async (status, retryable) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ errors: [] }, { status })),
    );

    await expect(users.getUser("user_fixture")).rejects.toMatchObject({
      code: "auth-clerk/external-service-error",
      extensions: { retryable, upstreamStatus: status },
    });
  });
});
