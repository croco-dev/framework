import { runInNewContext } from "node:vm";
import { Problem, ProblemCategory } from "@croco/problems-core";
import { describe, expect, expectTypeOf, it } from "vitest";
import { restFormIssueCases } from "../../../../test-fixtures/restFormIssueCases";
import {
  ProblemClientError,
  ProblemFetchUnavailableError,
  ProblemResponseError,
  ProblemStatusMismatchError,
  assertProblemExhaustive,
  extractProblemFormFieldErrors,
  fetchOptionalProblemJson,
  fetchProblemJson,
  handleJsonResponse,
  handleJsonResult,
  isProblemDetails,
  parseProblemDetails,
  readJsonProblemResult,
  readOptionalJsonResponse,
  readOptionalJsonResult,
  readOptionalJsonProblemResult,
  toProblemFormProblem,
  type ProblemClientResult,
  type ProblemDeclaration,
  type ProblemDetails,
  type ProblemResult,
} from "../index";

const userNotFoundProblem = {
  type: "https://docs.croco.dev/problems/user-not-found",
  title: "Not Found",
  status: 404,
  code: "USER_NOT_FOUND",
  detail: "User 1 was not found.",
  instance: "/users/1",
  traceId: "trace-1",
};

const validationProblem = {
  type: "about:blank",
  title: "Validation Error",
  status: 422,
  code: "VALIDATION_FAILED",
  detail: "Name is required.",
  fields: {
    name: ["Name is required."],
    ignored: [123],
  },
};

const declaredProblems = [
  {
    code: "USER_NOT_FOUND",
    category: "NotFound",
    status: 404,
    cookbookPath: "/reference/problem-recovery-cookbook/#user-not-found",
  },
  { code: "VALIDATION_FAILED", category: "ValidationError", status: 422 },
] as const satisfies readonly ProblemDeclaration[];

type DeclaredProblem = (typeof declaredProblems)[number];

describe("frontend Problem client runtime", () => {
  it("parses RFC 7807 Problem details while preserving extension fields", () => {
    const parsed = parseProblemDetails(userNotFoundProblem);

    expect(parsed).toBe(userNotFoundProblem);
    expect(isProblemDetails(userNotFoundProblem)).toBe(true);
    expect(parsed?.code).toBe("USER_NOT_FOUND");
    expect(parsed?.status).toBe(404);
    expect(parsed?.type).toBe("https://docs.croco.dev/problems/user-not-found");
    expect(parsed?.detail).toBe("User 1 was not found.");
    expect(parsed?.traceId).toBe("trace-1");
  });

  it("rejects incomplete Problem-like values", () => {
    expect(isProblemDetails({ title: "Not Found", status: 404, code: "MISSING_TYPE" })).toBe(false);
    expect(isProblemDetails({ ...userNotFoundProblem, status: "404" })).toBe(false);
  });

  it("returns declared Problem failures for generated-client style results", async () => {
    const result = await handleJsonResult<{ readonly id: string }, DeclaredProblem>(
      jsonResponse(userNotFoundProblem, 404),
      declaredProblems,
    );

    expect(result.ok).toBe(false);

    if (!result.ok && result.kind === "problem") {
      expect(result.code).toBe("USER_NOT_FOUND");
      expect(result.category).toBe("NotFound");
      expect(result.problem.detail).toBe("User 1 was not found.");
      expect(result.problem.traceId).toBe("trace-1");
      if (result.declaration.code === "USER_NOT_FOUND") {
        expect(result.declaration.cookbookPath).toBe(
          "/reference/problem-recovery-cookbook/#user-not-found",
        );
      } else {
        throw new Error("Expected USER_NOT_FOUND declaration.");
      }
      expectTypeOf(result.problem.code).toEqualTypeOf<"USER_NOT_FOUND" | "VALIDATION_FAILED">();
    } else {
      throw new Error("Expected declared Problem result.");
    }
  });

  it("keeps undeclared Problems external for declared generated-client results", async () => {
    const result = await handleJsonResult<{ readonly id: string }, DeclaredProblem>(
      jsonResponse({ ...userNotFoundProblem, code: "OTHER_PROBLEM" }, 404),
      declaredProblems,
    );

    expect(result.ok).toBe(false);

    if (!result.ok && result.kind === "external") {
      expect(result.error).toBeInstanceOf(ProblemClientError);
      expect(result.body).toMatchObject({ code: "OTHER_PROBLEM" });
    } else {
      throw new Error("Expected external failure for undeclared Problem.");
    }
  });

  it("rejects HTTP and Problem status mismatches for direct responses", async () => {
    const response = jsonResponse(userNotFoundProblem, 500);
    const request = handleJsonResponse(response);

    await expect(request).rejects.toBeInstanceOf(ProblemStatusMismatchError);
    await expect(request).rejects.toMatchObject({
      category: ProblemCategory.InternalServerError,
      code: "frontend-problems/status-mismatch",
      httpStatus: 500,
      name: "ProblemStatusMismatchError",
      problemCode: "USER_NOT_FOUND",
      problemStatus: 404,
      response,
      status: 500,
    });
    await expect(request).rejects.toBeInstanceOf(Problem);
    await expect(request).rejects.toThrow(
      "Problem response status mismatch for USER_NOT_FOUND: HTTP 500, Problem 404",
    );
  });

  it("preserves status-only mismatch construction for existing callers", () => {
    const response = jsonResponse(userNotFoundProblem, 500);
    const error = new ProblemStatusMismatchError(response, 404);

    expect(error).toMatchObject({
      httpStatus: 500,
      problemCode: undefined,
      problemStatus: 404,
      response,
    });
    expect(error.message).toBe("Problem response status mismatch: HTTP 500, Problem 404");
  });

  it("keeps HTTP and Problem status mismatches external for generated-client results", async () => {
    const response = jsonResponse(userNotFoundProblem, 500);
    const result = await handleJsonResult<{ readonly id: string }, DeclaredProblem>(
      response,
      declaredProblems,
    );

    expect(result).toMatchObject({
      ok: false,
      kind: "external",
      body: userNotFoundProblem,
      error: {
        category: ProblemCategory.InternalServerError,
        code: "frontend-problems/status-mismatch",
        httpStatus: 500,
        name: "ProblemStatusMismatchError",
        problemCode: "USER_NOT_FOUND",
        problemStatus: 404,
        status: 500,
      },
      response,
    });
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "external") {
      expect(result.error).toBeInstanceOf(ProblemStatusMismatchError);
      expect(result.error).toBeInstanceOf(Problem);
    }
  });

  it("keeps HTTP and Problem status mismatches external for generic Problem results", async () => {
    const response = jsonResponse(userNotFoundProblem, 500);
    const result = await readJsonProblemResult(response);

    expect(result).toMatchObject({
      ok: false,
      kind: "external",
      body: userNotFoundProblem,
      error: {
        httpStatus: 500,
        name: "ProblemStatusMismatchError",
        problemCode: "USER_NOT_FOUND",
        problemStatus: 404,
      },
      response,
    });
  });

  it("returns generic Problem failures for shared fetch wrappers", async () => {
    const fetch = async () => jsonResponse(userNotFoundProblem, 404);
    const result = await fetchProblemJson<{ readonly id: string }>("/users/1", undefined, {
      fetch,
    });

    expect(result.ok).toBe(false);

    if (!result.ok && result.kind === "problem") {
      expect(result.code).toBe("USER_NOT_FOUND");
      expect(result.status).toBe(404);
      expect(result.problem.traceId).toBe("trace-1");
      expect(result.declaration).toBeUndefined();
    } else {
      throw new Error("Expected generic Problem failure.");
    }
  });

  it("distinguishes non-Problem HTTP failures from Problem failures", async () => {
    const result = await readJsonProblemResult(jsonResponse({ message: "upstream failed" }, 502));

    expect(result.ok).toBe(false);

    if (!result.ok && result.kind === "external") {
      expect(result.error).toBeInstanceOf(ProblemResponseError);
      expect(result.body).toEqual({ message: "upstream failed" });
    } else {
      throw new Error("Expected external failure.");
    }
  });

  describe.each([
    ["required response", (response: Response) => handleJsonResponse(response), true],
    ["optional response", (response: Response) => readOptionalJsonResponse(response), true],
    ["required result", (response: Response) => handleJsonResult(response), false],
    ["Problem result", (response: Response) => readJsonProblemResult(response), false],
    ["optional result", (response: Response) => readOptionalJsonResult(response), false],
    [
      "optional Problem result",
      (response: Response) => readOptionalJsonProblemResult(response),
      false,
    ],
  ] as const)("non-JSON error evidence: %s", (_name, reader, throws) => {
    async function readFailure(response: Response): Promise<ProblemResponseError> {
      const result = throws ? await captureRejectedValue(reader(response)) : await reader(response);
      if (throws) {
        expect(result).toBeInstanceOf(ProblemResponseError);
        return result as ProblemResponseError;
      }
      expect(result).toMatchObject({ ok: false, kind: "external", response });
      const failure = result as { readonly error: ProblemResponseError; readonly body?: unknown };
      expect(failure.error).toBeInstanceOf(ProblemResponseError);
      expect(failure.body).toBe(failure.error.body);
      if (failure.error.body === undefined) {
        expect(failure).not.toHaveProperty("body");
      }
      return failure.error;
    }

    it.each([
      [502, "text/html", "<html><body>502 Bad Gateway: upstream connect error</body></html>"],
      [503, "text/plain", "Service unavailable"],
      [400, "text/plain", "Bad request"],
    ])("keeps the body excerpt and parse cause for HTTP %s", async (status, contentType, body) => {
      const response = new Response(body, { status, headers: { "content-type": contentType } });
      const error = await readFailure(response);
      expect(error).toMatchObject({ body, bodyTruncated: false, contentType, response });
      expect(error.cause).toBeInstanceOf(SyntaxError);
      expect(error.cause).toMatchObject({ message: "Response body is not valid JSON." });
      expect(response.bodyUsed).toBe(true);
    });

    it("redacts and bounds the body and sanitizes the parse cause", async () => {
      const secret = "gateway-private-secret";
      const body = `password=${secret}\nmessage=${"x".repeat(600)}`;
      const error = await readFailure(textResponse(body, 503));
      expect(error.bodyTruncated).toBe(true);
      expect(typeof error.body).toBe("string");
      const excerpt = error.body as string;
      expect(excerpt).toContain("[redacted]");
      expect(excerpt).not.toContain(secret);
      expect(excerpt.length).toBeLessThanOrEqual(500);
      expect(excerpt).toMatch(/\.\.\.$/);
      expect(error.cause).toBeInstanceOf(SyntaxError);
      expect(String(error.cause)).not.toContain(secret);
    });

    it("preserves absent evidence for empty error bodies", async () => {
      const error = await readFailure(textResponse("", 500));
      expect(error.body).toBeUndefined();
      expect(error.cause).toBeUndefined();
      expect(error.bodyTruncated).toBe(false);
    });

    it.each([createAbortError(), new TypeError("Body read failed")])(
      "preserves absent evidence when reading the body fails: %s",
      async (cause) => {
        const response = new Response(
          new ReadableStream({
            start(controller) {
              controller.error(cause);
            },
          }),
          {
            status: 502,
          },
        );
        const error = await readFailure(response);
        expect(error.body).toBeUndefined();
        expect(error.cause).toBeUndefined();
      },
    );
  });

  it("returns success data and optional valid, empty, and 204 success bodies", async () => {
    await expect(
      fetchProblemJson<{ readonly id: string }>("/users/1", undefined, {
        fetch: async () => jsonResponse({ id: "1" }),
      }),
    ).resolves.toMatchObject({
      ok: true,
      data: { id: "1" },
    });

    await expect(readOptionalJsonProblemResult(jsonResponse({ id: "1" }))).resolves.toMatchObject({
      ok: true,
      data: { id: "1" },
    });

    await expect(
      readOptionalJsonProblemResult(new Response("", { status: 200 })),
    ).resolves.toMatchObject({
      ok: true,
      data: undefined,
    });

    await expect(
      readOptionalJsonProblemResult(new Response(null, { status: 204 })),
    ).resolves.toMatchObject({
      ok: true,
      data: undefined,
    });
  });

  describe.each([
    ["required result", (response: Response) => handleJsonResult(response)],
    ["required Problem result", (response: Response) => readJsonProblemResult(response)],
    [
      "required fetch result",
      (response: Response) =>
        fetchProblemJson("/users/1", undefined, { fetch: async () => response }),
    ],
  ] as const)("%s success body", (_name, readResult) => {
    it.each([new TypeError("Body read failed"), new SyntaxError("Stream decoder failed")])(
      "returns an external failure with the original stream error: %s",
      async (cause) => {
        const response = new Response(
          new ReadableStream({
            start(controller) {
              controller.error(cause);
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
        const result = await readResult(response);

        if (result.ok || result.kind !== "external") {
          expect.fail("Expected an external body read failure.");
        }
        expect(result.response).toBe(response);
        expect(result.error).toBeInstanceOf(ProblemResponseError);
        expect(result.error).toMatchObject({ response, contentType: "application/json" });
        expect((result.error as ProblemResponseError).cause).toBe(cause);
        expect(result).not.toHaveProperty("body");
      },
    );

    it.each([
      ["local", () => new DOMException("The operation was aborted.", "AbortError")],
      [
        "cross-realm",
        () =>
          runInNewContext(
            'Object.assign(new Error("The operation was aborted."), { name: "AbortError" })',
          ) as unknown,
      ],
    ] as const)("preserves %s stream cancellation identity", async (_realm, createCause) => {
      const cause = createCause();
      const response = new Response(
        new ReadableStream({
          start(controller) {
            controller.error(cause);
          },
        }),
      );

      await expect(readResult(response)).rejects.toBe(cause);
    });

    it.each([
      ["empty", () => new Response("")],
      ["204", () => new Response(null, { status: 204 })],
      ["malformed", () => new Response('{"password":"fixture-secret",')],
    ] as const)(
      "preserves the sanitized parse failure for a %s body",
      async (_body, createResponse) => {
        const response = createResponse();
        const result = await readResult(response);

        if (result.ok || result.kind !== "external") {
          expect.fail("Expected an external JSON parse failure.");
        }
        expect(result.response).toBe(response);
        expect(result.error).toBeInstanceOf(ProblemResponseError);
        expect((result.error as ProblemResponseError).cause).toMatchObject({
          message: "Response body is not valid JSON.",
        });
        expect(result).not.toHaveProperty("body");
      },
    );
  });

  describe.each([
    ["optional result", (response: Response) => readOptionalJsonResult(response)],
    ["optional Problem result", (response: Response) => readOptionalJsonProblemResult(response)],
    [
      "optional fetch result",
      (response: Response) =>
        fetchOptionalProblemJson("/users/1", undefined, { fetch: async () => response }),
    ],
  ] as const)("%s body reads", (_name, readResult) => {
    it.each([new TypeError("Body read failed"), { reason: "connection lost" }])(
      "returns an external failure preserving the response and cause: %s",
      async (cause) => {
        const response = new Response(
          new ReadableStream({
            start(controller) {
              controller.error(cause);
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
        const result = await readResult(response);

        if (result.ok || result.kind !== "external") {
          expect.fail("Expected an external body read failure.");
        }
        expect(result.response).toBe(response);
        expect(result.error).toBeInstanceOf(ProblemResponseError);
        expect(result.error).toMatchObject({ response, contentType: "application/json" });
        expect((result.error as ProblemResponseError).cause).toBe(cause);
        expect(result.body).toBeUndefined();
      },
    );

    it.each([
      ["local", () => new DOMException("The operation was aborted.", "AbortError")],
      [
        "cross-realm",
        () =>
          runInNewContext(
            'Object.assign(new Error("The operation was aborted."), { name: "AbortError" })',
          ) as unknown,
      ],
    ] as const)("preserves %s stream cancellation identity", async (_realm, createCause) => {
      const cause = createCause();
      const response = new Response(
        new ReadableStream({
          start(controller) {
            controller.error(cause);
          },
        }),
      );

      await expect(readResult(response)).rejects.toBe(cause);
    });

    it("preserves read failures whose name cannot be inspected", async () => {
      const cause = Object.defineProperty({}, "name", {
        get() {
          throw new Error("Unreadable failure name");
        },
      });
      const response = new Response(
        new ReadableStream({
          start(controller) {
            controller.error(cause);
          },
        }),
      );
      const result = await readResult(response);

      if (result.ok || result.kind !== "external") {
        expect.fail("Expected an external body read failure.");
      }
      expect(result.response).toBe(response);
      expect((result.error as ProblemResponseError).cause).toBe(cause);
    });

    it.each([
      ["JSON", () => jsonResponse({ id: "1" }), { id: "1" }],
      ["empty", () => new Response(""), undefined],
      ["204", () => new Response(null, { status: 204 }), undefined],
    ] as const)("preserves %s success", async (_body, createResponse, data) => {
      const response = createResponse();
      await expect(readResult(response)).resolves.toEqual({ ok: true, data, response });
    });
  });

  it("normalizes malformed successful JSON into typed response failures", async () => {
    const requiredThrowingResponse = textResponse("{not-json", 200);
    const requiredError = await captureRejectedValue(handleJsonResponse(requiredThrowingResponse));

    expect(requiredError).toBeInstanceOf(ProblemResponseError);
    expect(requiredError).toMatchObject({ response: requiredThrowingResponse });
    expect((requiredError as { readonly cause?: unknown }).cause).toBeInstanceOf(SyntaxError);

    const requiredResultResponse = textResponse("{not-json", 200);
    const requiredResult = await handleJsonResult(requiredResultResponse);
    expect(requiredResult).toMatchObject({
      ok: false,
      kind: "external",
      response: requiredResultResponse,
      error: expect.any(ProblemResponseError),
    });
    if (requiredResult.ok || requiredResult.kind !== "external") {
      expect.fail("Expected an external failure result.");
    }
    expect((requiredResult.error as { readonly cause?: unknown }).cause).toBeInstanceOf(
      SyntaxError,
    );

    const optionalThrowingResponse = textResponse("{not-json", 200);
    const optionalError = await captureRejectedValue(
      readOptionalJsonResponse(optionalThrowingResponse),
    );
    expect(optionalError).toBeInstanceOf(ProblemResponseError);
    expect((optionalError as { readonly cause?: unknown }).cause).toBeInstanceOf(SyntaxError);

    const optionalResultResponse = textResponse("{not-json", 200);
    const optionalResult = await readOptionalJsonResult(optionalResultResponse);
    expect(optionalResult).toMatchObject({
      ok: false,
      kind: "external",
      response: optionalResultResponse,
      body: "{not-json",
      error: expect.any(ProblemResponseError),
    });
    if (optionalResult.ok || optionalResult.kind !== "external") {
      expect.fail("Expected an external failure result.");
    }
    expect((optionalResult.error as { readonly cause?: unknown }).cause).toBeInstanceOf(
      SyntaxError,
    );
    expect(optionalResult.error).toMatchObject({
      body: "{not-json",
      bodyTruncated: false,
      contentType: "text/plain",
    });

    const genericRequiredResponse = textResponse("{not-json", 200);
    const genericRequiredResult = await readJsonProblemResult(genericRequiredResponse);
    expect(genericRequiredResult).toMatchObject({
      ok: false,
      kind: "external",
      response: genericRequiredResponse,
      error: expect.any(ProblemResponseError),
    });

    const genericOptionalResponse = textResponse("{not-json", 200);
    const genericOptionalResult = await readOptionalJsonProblemResult(genericOptionalResponse);
    expect(genericOptionalResult).toMatchObject({
      ok: false,
      kind: "external",
      response: genericOptionalResponse,
      body: "{not-json",
      error: expect.any(ProblemResponseError),
    });
  });

  it("bounds and redacts malformed optional JSON evidence with content type metadata", async () => {
    const secret = "top secret remaining";
    const awsAccessKey = "AKIAIOSFODNN7EXAMPLE";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature";
    const body = `password=${secret}\naws=${awsAccessKey}\njwt=${jwt}\nmessage=${"x".repeat(600)}`;
    const response = new Response(body, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      status: 200,
    });
    const result = await readOptionalJsonResult(response);

    expect(result).toMatchObject({
      ok: false,
      kind: "external",
      response,
      error: expect.any(ProblemResponseError),
    });
    if (result.ok || result.kind !== "external") {
      expect.fail("Expected an external failure result.");
    }
    if (!(result.error instanceof ProblemResponseError)) {
      expect.fail("Expected a ProblemResponseError.");
    }

    expect(result.body).toEqual(result.error.body);
    if (typeof result.body !== "string") {
      expect.fail("Expected string response evidence.");
    }
    for (const sensitiveValue of [secret, awsAccessKey, jwt]) {
      expect(result.body).not.toContain(sensitiveValue);
    }
    expect(result.body).toContain("[redacted]");
    expect(result.body.length).toBeLessThanOrEqual(500);
    expect(result.body).toMatch(/\.\.\.$/);
    expect(result.error).toMatchObject({
      bodyTruncated: true,
      cause: expect.objectContaining({ message: "Response body is not valid JSON." }),
      contentType: "text/plain; charset=utf-8",
    });

    const throwingResponse = new Response(body, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      status: 200,
    });
    const throwingError = await captureRejectedValue(readOptionalJsonResponse(throwingResponse));

    expect(throwingError).toMatchObject({
      body: result.body,
      bodyTruncated: true,
      cause: expect.objectContaining({ message: "Response body is not valid JSON." }),
      contentType: "text/plain; charset=utf-8",
    });
    expect(String((throwingError as { readonly cause?: unknown }).cause)).not.toContain(secret);
  });

  it("redacts malformed JSON values whose sensitive field labels use escapes", async () => {
    const cases = [
      ["pass\\u0077ord", "escaped-password"],
      ["authoriz\\u0061tion", "escaped-authorization"],
      ["api\\u004bey", "escaped-api-key"],
      ["coo\\u006bie", "escaped-cookie"],
    ] as const;

    for (const [encodedLabel, secret] of cases) {
      for (const quote of ['"', "'"] as const) {
        const result = await readOptionalJsonResult(
          new Response(`${quote}${encodedLabel}${quote}:${quote}${secret}${quote},`, {
            headers: { "content-type": "application/json" },
            status: 200,
          }),
        );

        if (result.ok || result.kind !== "external") {
          expect.fail("Expected an external failure result.");
        }

        expect(result.body).toContain("[redacted]");
        expect(result.body).not.toContain(secret);
        expect(result.error).toMatchObject({ body: result.body });
      }
    }
  });

  it("redacts escaped sensitive labels nested in malformed objects and arrays", async () => {
    const cases = [
      ['{"outer":{"pass\\u0077ord":"nested-object-secret"}},', "nested-object-secret"],
      ['{"outer":[{"pass\\u0077ord":"nested-array-secret"}]},', "nested-array-secret"],
    ] as const;

    for (const [body, secret] of cases) {
      const result = await readOptionalJsonResult(
        new Response(body, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      );

      if (result.ok || result.kind !== "external") {
        expect.fail("Expected an external failure result.");
      }

      expect(result.body).toContain("[redacted]");
      expect(result.body).not.toContain(secret);
      expect(result.error).toMatchObject({ body: result.body });
    }
  });

  it("redacts structured values owned by escaped sensitive labels in malformed JSON", async () => {
    const cases = [
      ['{"pass\\u0077ord":{"inner":"object-secret"}},', "object-secret"],
      ['{"pass\\u0077ord":["array-secret"]},', "array-secret"],
      ['{"outer":{"pass\\u0077ord":{"inner":"nested-object-secret"}}},', "nested-object-secret"],
      ['{"outer":[{"pass\\u0077ord":["nested-array-secret"]}]},', "nested-array-secret"],
      ['{"pass\\u0077ord":{"inner":"incomplete-object-secret"', "incomplete-object-secret"],
      ['{"pass\\u0077ord":["incomplete-array-secret"', "incomplete-array-secret"],
      [
        `{"padding":"${"x".repeat(430)}","pass\\u0077ord":{"inner":"boundary-secret","tail":"${"y".repeat(200)}"}},`,
        "boundary-secret",
      ],
    ] as const;

    for (const [body, secret] of cases) {
      const result = await readOptionalJsonResult(
        new Response(body, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      );

      if (result.ok || result.kind !== "external") {
        expect.fail("Expected an external failure result.");
      }

      expect(result.body).toContain("[redacted]");
      expect(result.body).not.toContain(secret);
      expect(result.error).toMatchObject({ body: result.body });
    }
  });

  it("bounds sanitization before redacting incomplete private keys", () => {
    const privateKeyMarker = "-----BEGIN PRIVATE KEY-----";
    const error = new ProblemResponseError(
      new Response(null, { status: 200 }),
      privateKeyMarker.repeat(20_000),
    );

    expect(error.body).toBe("[redacted]...");
    expect(error.body).not.toContain(privateKeyMarker);
    expect(error.body).toHaveLength(13);
    expect(error.bodyTruncated).toBe(true);
  });

  it("caps evidence that expands during redaction", () => {
    const error = new ProblemResponseError(
      new Response(null, { status: 200 }),
      "pwd=x;".repeat(80),
    );

    expect(error.body).toHaveLength(500);
    expect(error.body).not.toContain("=x");
    expect(error.body).toMatch(/\.\.\.$/);
    expect(error.bodyTruncated).toBe(true);
  });

  it("redacts structured secrets that cross the excerpt boundary", () => {
    const jwtHeader = "eyJhbGciOiJIUzI1NiJ9";
    const jwtPayload = "eyJzc24iOiIxMjMtNDUtNjc4OSJ9";
    const prefix = "x".repeat(497 - jwtHeader.length - jwtPayload.length - 1);
    const error = new ProblemResponseError(
      new Response(null, { status: 200 }),
      `${prefix}${jwtHeader}.${jwtPayload}.${"s".repeat(100)}`,
    );

    expect(error.body).not.toContain(jwtHeader);
    expect(error.body).not.toContain(jwtPayload);
    expect(error.body).toBe(`${prefix}[redacted]...`);
    expect(error.bodyTruncated).toBe(true);
  });

  it("keeps external result bodies aligned with redacted error evidence", async () => {
    const secret = "top secret remaining";
    const response = new Response(new TextEncoder().encode(JSON.stringify(`password=${secret}`)), {
      status: 500,
    });
    const result = await handleJsonResult(response);

    expect(result).toMatchObject({
      ok: false,
      kind: "external",
      response,
      body: "password=[redacted]",
      error: expect.any(ProblemResponseError),
    });
    if (result.ok || result.kind !== "external") {
      expect.fail("Expected an external failure result.");
    }
    if (!(result.error instanceof ProblemResponseError)) {
      expect.fail("Expected a ProblemResponseError.");
    }

    expect(result.body).toBe(result.error.body);
    expect(result.body).not.toContain(secret);
    expect(result.error).toMatchObject({
      bodyTruncated: false,
      contentType: undefined,
    });
  });

  it("recursively redacts and bounds structured response evidence", () => {
    const password = "nested-password";
    const token = "nested-token";
    const body = {
      account: {
        password,
        sessions: [{ accessToken: token, note: `Bearer ${token}` }],
      },
      message: "upstream failed",
    };
    const error = new ProblemResponseError(new Response(null, { status: 502 }), body);

    expect(error.body).toEqual({
      account: {
        password: "[redacted]",
        sessions: [{ accessToken: "[redacted]", note: "[redacted]" }],
      },
      message: "upstream failed",
    });
    expect(error.body).not.toBe(body);
    expect(JSON.stringify(error.body)).not.toContain(password);
    expect(JSON.stringify(error.body)).not.toContain(token);
    expect(error.bodyTruncated).toBe(false);

    const oversizedError = new ProblemResponseError(new Response(null, { status: 502 }), {
      password,
      payload: "x".repeat(1_000),
    });

    expect(typeof oversizedError.body).toBe("string");
    expect(String(oversizedError.body)).not.toContain(password);
    expect(String(oversizedError.body)).toHaveLength(500);
    expect(String(oversizedError.body)).toMatch(/\.\.\.$/);
    expect(oversizedError.bodyTruncated).toBe(true);
  });

  it("preserves __proto__ as inert structured response evidence", () => {
    const body = JSON.parse(
      '{"__proto__":{"admin":true,"password":"nested-secret"},"message":"bad"}',
    );
    const error = new ProblemResponseError(new Response(null, { status: 502 }), body);

    if (error.body === null || typeof error.body !== "object") {
      expect.fail("Expected structured response evidence.");
    }

    expect(Object.getPrototypeOf(error.body)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(error.body, "__proto__")).toBe(true);
    expect((error.body as Record<string, unknown>).__proto__).toEqual({
      admin: true,
      password: "[redacted]",
    });
    expect((error.body as Record<string, unknown>).admin).toBeUndefined();
    expect(JSON.stringify(error.body)).not.toContain("nested-secret");
  });

  it("does not execute accessors or propagate proxy failures while sanitizing evidence", () => {
    let getterCalls = 0;
    const body = {
      get message(): string {
        getterCalls += 1;
        throw new Error("getter exploded");
      },
    };
    const accessorError = new ProblemResponseError(new Response(null, { status: 502 }), body);

    expect(getterCalls).toBe(0);
    expect(accessorError.body).toEqual({ message: "[unsupported]" });
    expect(accessorError.bodyTruncated).toBe(true);

    const throwingProxy = new Proxy(
      {},
      {
        ownKeys(): never {
          throw new Error("proxy exploded");
        },
      },
    );
    const proxyError = new ProblemResponseError(new Response(null, { status: 502 }), throwingProxy);

    expect(proxyError.body).toBe("[unsupported]");
    expect(proxyError.bodyTruncated).toBe(true);
  });

  it("preserves response body cancellation identity for throwing helpers", async () => {
    const requiredThrowingAbort = createAbortError();
    await expect(handleJsonResponse(unreadableJsonResponse(requiredThrowingAbort))).rejects.toBe(
      requiredThrowingAbort,
    );

    const optionalThrowingAbort = createAbortError();
    await expect(
      readOptionalJsonResponse(unreadableTextResponse(optionalThrowingAbort)),
    ).rejects.toBe(optionalThrowingAbort);
  });

  it("throws a stable coded error when no fetch implementation is available", async () => {
    const originalFetch = globalThis.fetch;

    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: undefined,
      writable: true,
    });

    try {
      const request = fetchProblemJson("/users/1");

      await expect(request).rejects.toBeInstanceOf(ProblemFetchUnavailableError);
      await expect(request).rejects.toMatchObject({
        category: ProblemCategory.InternalServerError,
        code: "frontend-problems/fetch-unavailable",
        name: "ProblemFetchUnavailableError",
        status: 500,
      });

      const error = await captureRejectedValue(request);
      expectProblemFetchUnavailableError(error);
      expect(error.toJSON()).toMatchObject({
        code: "frontend-problems/fetch-unavailable",
        status: 500,
        title: "Internal Server Error",
      });
    } finally {
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        value: originalFetch,
        writable: true,
      });
    }
  });

  it("maps declared validation Problems to form field failures", async () => {
    const result = await handleJsonResult<unknown, DeclaredProblem>(
      jsonResponse(validationProblem, 422),
      declaredProblems,
    );

    if (!result.ok && result.kind === "problem") {
      const formProblem = toProblemFormProblem<"name" | "email", DeclaredProblem>(result, [
        "name",
        "email",
      ]);

      expect(formProblem).toMatchObject({
        kind: "field-validation",
        code: "VALIDATION_FAILED",
        fields: {
          name: ["Name is required."],
        },
      });
      return;
    }

    throw new Error("Expected validation Problem result.");
  });

  it("maps REST body issues to form field errors", () => {
    const problem = {
      ...validationProblem,
      fields: undefined,
      issues: [
        { path: "body.name", message: "Name is required." },
        { path: "body.email", message: "Email is invalid." },
      ],
    };

    expect(extractProblemFormFieldErrors(problem, ["name", "email"])).toEqual({
      name: ["Name is required."],
      email: ["Email is invalid."],
    });
  });

  it.each(restFormIssueCases)(
    "extracts form field errors when $name",
    ({ extensions, expected, fieldNames }) => {
      expect(
        extractProblemFormFieldErrors(
          { ...validationProblem, fields: undefined, ...extensions },
          fieldNames,
        ),
      ).toEqual(expected);
    },
  );

  it("matches a nested issue path only when its full field name is declared", () => {
    const problem = {
      ...validationProblem,
      fields: undefined,
      issues: [{ path: "body.address.city", message: "City is required." }],
    };

    expect(extractProblemFormFieldErrors(problem, ["address.city"])).toEqual({
      "address.city": ["City is required."],
    });
  });

  it("exposes Result and Problem types for frontend consumers", () => {
    expectTypeOf<ProblemDetails<"USER_NOT_FOUND", 404>>().toHaveProperty("traceId");
    expectTypeOf<ProblemResult<{ readonly id: string }>>().toMatchTypeOf<
      | { readonly ok: true; readonly data: { readonly id: string } }
      | { readonly ok: false; readonly kind: "problem" }
      | { readonly ok: false; readonly kind: "external" }
    >();
    expectTypeOf<ProblemClientResult<{ readonly id: string }, DeclaredProblem>>().toMatchTypeOf<
      | { readonly ok: true; readonly data: { readonly id: string } }
      | { readonly ok: false; readonly kind: "problem"; readonly declaration: DeclaredProblem }
      | { readonly ok: false; readonly kind: "external" }
    >();
  });

  it("throws a stable exhaustive handling error", () => {
    expect(() => assertProblemExhaustive({ code: "UNHANDLED" } as never)).toThrow(
      "Unhandled Problem variant: UNHANDLED",
    );
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
    status,
  });
}

function textResponse(body: string, status: number): Response {
  return new Response(body, {
    headers: { "Content-Type": "text/plain" },
    status,
  });
}

function unreadableTextResponse(cause: unknown): Response {
  const response = new Response("unreadable", { status: 200 });
  Object.defineProperty(response, "text", {
    configurable: true,
    value: async () => Promise.reject(cause),
  });

  return response;
}

function unreadableJsonResponse(cause: unknown): Response {
  const response = new Response("unreadable", { status: 200 });
  Object.defineProperty(response, "json", {
    configurable: true,
    value: async () => Promise.reject(cause),
  });

  return response;
}

function createAbortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";

  return error;
}

async function captureRejectedValue(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  expect.fail("Expected promise to reject.");
}

function expectProblemFetchUnavailableError(
  error: unknown,
): asserts error is ProblemFetchUnavailableError {
  expect(error).toBeInstanceOf(ProblemFetchUnavailableError);
}
