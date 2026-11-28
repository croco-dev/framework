import "reflect-metadata";
import { EventEmitter } from "node:events";

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { Container } from "@croco/framework-context";
import { Logger } from "@croco/framework-logger";
import { ProblemFactory } from "@croco/problems-core";
import { createAdaptorServer } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp as createCrocoApp } from "../libs/CrocoApp";
import { ErrorHandler } from "../libs/ErrorHandler";
import { HealthCheckRegistry } from "../libs/HealthCheckRegistry";
import { securityHeadersMiddleware } from "../libs/middleware/SecurityHeadersMiddleware";
import { declareSecurityMiddlewareCapabilities } from "../libs/middleware/SecurityMiddlewareMarker";
import type { ListenOptions, MiddlewareFunction } from "../libs/types";

vi.mock("@hono/node-server", () => ({
  createAdaptorServer: vi.fn((_options: unknown) => {
    const server = new EventEmitter();
    return Object.assign(server, {
      listen: () => {
        server.emit("listening");
      },
    });
  }),
}));

const OUTSIDE_ROOT_SENTINEL = "outside-root-secret";
const HIDDEN_FILE_SENTINEL = "HIDDEN_FILE_PLACEHOLDER=1";
const SPA_SHELL = "<html><body><main>spa shell</main></body></html>";
const STATIC_ACCEPT_HEADERS = ["text/html,application/xhtml+xml", "application/json"] as const;

type StaticFixture = {
  readonly directory: string;
  readonly outsideFileName: string;
  cleanup(): Promise<void>;
};

type StaticResponseContract = {
  readonly path: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly cacheControl: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly bodyKind: string;
  readonly leakedOutsideRootSentinel: boolean;
};

function createApp(config: Parameters<typeof createCrocoApp>[0]) {
  return createCrocoApp({ securityValidation: "off", diValidation: "off", ...config });
}

async function createStaticFixture(files: Record<string, string>): Promise<StaticFixture> {
  const directory = await mkdtemp(join(tmpdir(), "croco-static-conformance-"));
  const outsideFilePath = `${directory}-outside.txt`;

  await Promise.all(
    Object.entries(files).map(async ([filePath, contents]) => {
      const absolutePath = join(directory, filePath);
      await mkdir(dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, contents);
    }),
  );
  await writeFile(outsideFilePath, OUTSIDE_ROOT_SENTINEL);

  return {
    directory,
    outsideFileName: basename(outsideFilePath),
    async cleanup() {
      await Promise.all([
        rm(directory, { recursive: true, force: true }),
        rm(outsideFilePath, { force: true }),
      ]);
    },
  };
}

type StaticAppOptions = {
  readonly middlewares?: MiddlewareFunction[];
  readonly listen?: Omit<ListenOptions, "staticDir" | "spaFallback">;
};

async function createStaticApp(
  files: Record<string, string>,
  spaFallback = true,
  options: StaticAppOptions = {},
) {
  const app = createApp({
    controllers: [],
    ...(options.middlewares ? { middlewares: options.middlewares } : {}),
  });
  const fixture = await createStaticFixture(files);

  await app.listen(3000, { ...options.listen, staticDir: fixture.directory, spaFallback });

  return { app, fixture };
}

function readSecurityHeaders(response: Response) {
  return {
    frameOptions: response.headers.get("x-frame-options"),
    contentTypeOptions: response.headers.get("x-content-type-options"),
    strictTransportSecurity: response.headers.get("strict-transport-security"),
    contentSecurityPolicy: response.headers.get("content-security-policy"),
  };
}

const CONFIGURED_SECURITY_HEADERS = {
  frameOptions: "DENY",
  contentTypeOptions: "nosniff",
  strictTransportSecurity: "max-age=31536000; includeSubDomains",
  contentSecurityPolicy: "default-src 'self'",
};

async function readStaticResponseContract(
  path: string,
  response: Response,
): Promise<StaticResponseContract> {
  const body = await response.text();

  return {
    path: normalizePathForSnapshot(path),
    status: response.status,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    etag: response.headers.get("etag") === null ? null : "<etag>",
    lastModified: response.headers.get("last-modified") === null ? null : "<last-modified>",
    bodyKind: classifyBody(body),
    leakedOutsideRootSentinel: body.includes(OUTSIDE_ROOT_SENTINEL),
  };
}

function normalizePathForSnapshot(path: string): string {
  return path.replace(
    /croco-static-conformance-[^/]+-outside\.txt/g,
    "<outside-root-sentinel>.txt",
  );
}

async function expectAnsweredLikeMissingPaths(
  app: ReturnType<typeof createApp>,
  pathPairs: ReadonlyArray<readonly [requestedPath: string, missingPath: string]>,
): Promise<void> {
  for (const accept of STATIC_ACCEPT_HEADERS) {
    for (const [requestedPath, missingPath] of pathPairs) {
      const [requested, missing] = await Promise.all(
        [requestedPath, missingPath].map(async (path) => {
          const response = await app.fetch(
            new Request(`http://localhost${path}`, { headers: { Accept: accept } }),
          );
          const { path: _path, ...contract } = await readStaticResponseContract(path, response);
          return contract;
        }),
      );

      expect({ accept, requestedPath, ...requested }).toEqual({
        accept,
        requestedPath,
        ...missing,
      });
    }
  }
}

function classifyBody(body: string): string {
  if (body.includes(HIDDEN_FILE_SENTINEL)) {
    return "leaked:hidden-file";
  }
  if (body.includes('console.log("asset app")')) {
    return "asset:app-js";
  }
  if (body.includes('<svg data-icon="logo"')) {
    return "asset:nested-svg";
  }
  if (body.includes("<main>spa shell</main>")) {
    return "spa:index-html";
  }
  if (body.includes("404")) {
    return "transport:not-found";
  }
  return "transport:empty";
}

describe("Static asset and SPA fallback conformance", () => {
  beforeEach(() => {
    Container.reset();
    vi.mocked(createAdaptorServer).mockClear();

    const logger = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
      fatal: vi.fn(),
      child: () => logger,
    } as unknown as Logger;

    Container.set(Logger, logger);
    Container.set(ErrorHandler, new ErrorHandler(logger));
    Container.set(HealthCheckRegistry, new HealthCheckRegistry());
  });

  afterEach(() => {
    vi.mocked(createAdaptorServer).mockClear();
  });

  it("serves normal and nested static assets with conditional-request headers", async () => {
    const { app, fixture } = await createStaticApp({
      "index.html": "<html><body><main>spa shell</main></body></html>",
      "assets/app.js": 'console.log("asset app");',
      "assets/icons/logo.svg": '<svg data-icon="logo" viewBox="0 0 1 1"></svg>',
    });

    try {
      const first = await app.fetch(new Request("http://localhost/assets/app.js"));
      const etag = first.headers.get("etag");
      const lastModified = first.headers.get("last-modified");

      expect(etag).toBeTruthy();
      expect(lastModified).toBeTruthy();
      expect(first.headers.get("cache-control")).toBe("public, max-age=3600");

      const conditional = await app.fetch(
        new Request("http://localhost/assets/app.js", {
          headers: { "if-none-match": etag ?? "*" },
        }),
      );

      expect(conditional.status).toBe(304);
      expect(await conditional.text()).toBe("");

      const modifiedSince = await app.fetch(
        new Request("http://localhost/assets/app.js", {
          headers: { "if-modified-since": lastModified ?? new Date().toUTCString() },
        }),
      );

      expect(modifiedSince.status).toBe(304);

      const contracts = await Promise.all(
        ["/assets/app.js", "/assets/icons/logo.svg"].map(async (path) =>
          readStaticResponseContract(path, await app.fetch(new Request(`http://localhost${path}`))),
        ),
      );

      expect(contracts).toMatchInlineSnapshot(`
        [
          {
            "bodyKind": "asset:app-js",
            "cacheControl": "public, max-age=3600",
            "contentType": "text/javascript; charset=utf-8",
            "etag": "<etag>",
            "lastModified": "<last-modified>",
            "leakedOutsideRootSentinel": false,
            "path": "/assets/app.js",
            "status": 200,
          },
          {
            "bodyKind": "asset:nested-svg",
            "cacheControl": "public, max-age=3600",
            "contentType": "image/svg+xml; charset=utf-8",
            "etag": "<etag>",
            "lastModified": "<last-modified>",
            "leakedOutsideRootSentinel": false,
            "path": "/assets/icons/logo.svg",
            "status": 200,
          },
        ]
      `);
    } finally {
      await fixture.cleanup();
    }
  });

  it("serves SPA fallback with no-cache policy and conditional requests", async () => {
    const { app, fixture } = await createStaticApp({
      "index.html": "<html><body><main>spa shell</main></body></html>",
    });

    try {
      const first = await app.fetch(
        new Request("http://localhost/dashboard", {
          headers: { Accept: "text/html,application/xhtml+xml" },
        }),
      );
      const etag = first.headers.get("etag");

      expect(first.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      expect(etag).toBeTruthy();

      const conditional = await app.fetch(
        new Request("http://localhost/dashboard", {
          headers: {
            Accept: "text/html,application/xhtml+xml",
            "if-none-match": etag ?? "*",
          },
        }),
      );

      expect(conditional.status).toBe(304);
      expect(await conditional.text()).toBe("");
    } finally {
      await fixture.cleanup();
    }
  });

  it("streams large static assets without changing conditional-request headers", async () => {
    const { app, fixture } = await createStaticApp({
      "index.html": "<html><body><main>spa shell</main></body></html>",
      "assets/large.js": `${'console.log("large asset");\n'.repeat(100)}`,
    });

    try {
      const small = await app.fetch(new Request("http://localhost/assets/large.js"));
      expect(small.status).toBe(200);

      const streamedApp = createApp({ controllers: [] });
      await streamedApp.listen(3000, {
        staticDir: fixture.directory,
        spaFallback: true,
        staticStreamThresholdBytes: 1,
      });
      const streamed = await streamedApp.fetch(new Request("http://localhost/assets/large.js"));
      const etag = streamed.headers.get("etag");

      expect(streamed.status).toBe(200);
      expect(etag).toBeTruthy();
      expect(await streamed.text()).toContain("large asset");

      const conditional = await streamedApp.fetch(
        new Request("http://localhost/assets/large.js", {
          headers: { "if-none-match": etag ?? "*" },
        }),
      );

      expect(conditional.status).toBe(304);
      expect(await conditional.text()).toBe("");
    } finally {
      await fixture.cleanup();
    }
  });

  it("matches quoted entity-tag lists without splitting inside quotes", async () => {
    const { app, fixture } = await createStaticApp({
      "index.html": "<html><body><main>spa shell</main></body></html>",
      "assets/app.js": 'console.log("asset app");',
    });

    try {
      const first = await app.fetch(new Request("http://localhost/assets/app.js"));
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();

      const conditional = await app.fetch(
        new Request("http://localhost/assets/app.js", {
          headers: { "if-none-match": `"a,b", ${etag ?? "*"}` },
        }),
      );

      expect(conditional.status).toBe(304);
      expect(await conditional.text()).toBe("");
    } finally {
      await fixture.cleanup();
    }
  });

  it("serves HEAD for static assets and SPA fallback without a body", async () => {
    const { app, fixture } = await createStaticApp({
      "index.html": "<html><body><main>spa shell</main></body></html>",
      "assets/app.js": 'console.log("asset app");',
    });

    try {
      const getResponse = await app.fetch(new Request("http://localhost/assets/app.js"));
      const headResponse = await app.fetch(
        new Request("http://localhost/assets/app.js", { method: "HEAD" }),
      );

      expect(headResponse.status).toBe(200);
      expect(await headResponse.text()).toBe("");
      expect(headResponse.headers.get("etag")).toBe(getResponse.headers.get("etag"));
      expect(headResponse.headers.get("last-modified")).toBe(
        getResponse.headers.get("last-modified"),
      );
      expect(headResponse.headers.get("cache-control")).toBe(
        getResponse.headers.get("cache-control"),
      );
      expect(headResponse.headers.get("content-length")).toBe(
        (await getResponse.text()).length.toString(),
      );

      const fallbackHead = await app.fetch(
        new Request("http://localhost/dashboard", {
          method: "HEAD",
          headers: { Accept: "text/html,application/xhtml+xml" },
        }),
      );

      expect(fallbackHead.status).toBe(200);
      expect(await fallbackHead.text()).toBe("");
      expect(fallbackHead.headers.get("etag")).toBeTruthy();
      expect(fallbackHead.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps SPA fallback cache independent from the asset cache override", async () => {
    const app = createApp({ controllers: [] });
    const fixture = await createStaticFixture({
      "index.html": "<html><body><main>spa shell</main></body></html>",
      "assets/app.js": 'console.log("asset app");',
    });

    await app.listen(3000, {
      staticDir: fixture.directory,
      spaFallback: true,
      staticCacheControl: "public, max-age=31536000, immutable",
    });

    try {
      const asset = await app.fetch(new Request("http://localhost/assets/app.js"));
      const fallback = await app.fetch(
        new Request("http://localhost/dashboard", {
          headers: { Accept: "text/html,application/xhtml+xml" },
        }),
      );

      expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(fallback.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    } finally {
      await fixture.cleanup();
    }
  });

  it("locks missing asset and SPA fallback routing contracts", async () => {
    const { app, fixture } = await createStaticApp({
      "index.html": "<html><body><main>spa shell</main></body></html>",
      "assets/app.js": 'console.log("asset app");',
    });

    try {
      const requests = [
        new Request("http://localhost/dashboard", {
          headers: { Accept: "text/html,application/xhtml+xml" },
        }),
        new Request("http://localhost/assets/missing.js", {
          headers: { Accept: "text/html,application/xhtml+xml" },
        }),
        new Request("http://localhost/dashboard", {
          headers: { Accept: "application/json" },
        }),
      ];
      const contracts = await Promise.all(
        requests.map(async (request) =>
          readStaticResponseContract(new URL(request.url).pathname, await app.fetch(request)),
        ),
      );

      expect(contracts).toMatchInlineSnapshot(`
        [
          {
            "bodyKind": "spa:index-html",
            "cacheControl": "public, max-age=0, must-revalidate",
            "contentType": "text/html; charset=utf-8",
            "etag": "<etag>",
            "lastModified": "<last-modified>",
            "leakedOutsideRootSentinel": false,
            "path": "/dashboard",
            "status": 200,
          },
          {
            "bodyKind": "transport:not-found",
            "cacheControl": null,
            "contentType": "text/plain; charset=UTF-8",
            "etag": null,
            "lastModified": null,
            "leakedOutsideRootSentinel": false,
            "path": "/assets/missing.js",
            "status": 404,
          },
          {
            "bodyKind": "transport:not-found",
            "cacheControl": null,
            "contentType": "text/plain; charset=UTF-8",
            "etag": null,
            "lastModified": null,
            "leakedOutsideRootSentinel": false,
            "path": "/dashboard",
            "status": 404,
          },
        ]
      `);
    } finally {
      await fixture.cleanup();
    }
  });

  it("blocks decoded and URL-encoded traversal attempts from reading outside the static root", async () => {
    const { app, fixture } = await createStaticApp({
      "index.html": "<html><body><main>spa shell</main></body></html>",
      "assets/app.js": 'console.log("asset app");',
    });
    const decodedTraversalPath = `/assets/..%2f..%2f${fixture.outsideFileName}`;
    const encodedTraversalPath = `/assets/%2e%2e%2f%2e%2e%2f${fixture.outsideFileName}`;

    try {
      const requests = [decodedTraversalPath, encodedTraversalPath].map(
        (path) =>
          new Request(`http://localhost${path}`, {
            headers: { Accept: "text/html,application/xhtml+xml" },
          }),
      );
      const contracts = await Promise.all(
        requests.map(async (request) =>
          readStaticResponseContract(new URL(request.url).pathname, await app.fetch(request)),
        ),
      );

      expect(contracts).toMatchInlineSnapshot(`
        [
          {
            "bodyKind": "transport:not-found",
            "cacheControl": null,
            "contentType": "text/plain; charset=UTF-8",
            "etag": null,
            "lastModified": null,
            "leakedOutsideRootSentinel": false,
            "path": "/assets/..%2f..%2f<outside-root-sentinel>.txt",
            "status": 404,
          },
          {
            "bodyKind": "transport:not-found",
            "cacheControl": null,
            "contentType": "text/plain; charset=UTF-8",
            "etag": null,
            "lastModified": null,
            "leakedOutsideRootSentinel": false,
            "path": "/assets/%2e%2e%2f%2e%2e%2f<outside-root-sentinel>.txt",
            "status": 404,
          },
        ]
      `);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([false, true])(
    "answers dotfiles and dot directories exactly like missing paths (spaFallback: %s)",
    async (spaFallback) => {
      const { app, fixture } = await createStaticApp(
        {
          "index.html": SPA_SHELL,
          ".env": HIDDEN_FILE_SENTINEL,
          ".git/config": HIDDEN_FILE_SENTINEL,
          "assets/.hidden.js": HIDDEN_FILE_SENTINEL,
          ".well-known/.hidden": HIDDEN_FILE_SENTINEL,
        },
        spaFallback,
      );

      try {
        await expectAnsweredLikeMissingPaths(app, [
          ["/.env", "/missing"],
          ["/%2eenv", "/missing"],
          ["/.git/config", "/missing/config"],
          ["/%2Egit/config", "/missing/config"],
          ["/assets/.hidden.js", "/assets/missing.js"],
          ["/.well-known/.hidden", "/.well-known/missing"],
        ]);

        if (!spaFallback) {
          expect((await app.fetch(new Request("http://localhost/.env"))).status).toBe(404);
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it("keeps serving files under /.well-known/", async () => {
    const { app, fixture } = await createStaticApp({
      "index.html": SPA_SHELL,
      ".well-known/security.txt": "Contact: mailto:security@example.com",
    });

    try {
      const response = await app.fetch(new Request("http://localhost/.well-known/security.txt"));

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("Contact: mailto:security@example.com");
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([false, true])(
    "answers paths that cannot name a file like missing paths instead of failing (spaFallback: %s)",
    async (spaFallback) => {
      const { app, fixture } = await createStaticApp({ "index.html": SPA_SHELL }, spaFallback);
      const overLongSegment = `/${"a".repeat(300)}`;

      try {
        await expectAnsweredLikeMissingPaths(app, [
          ["/index.html/anything", "/missing/anything"],
          [overLongSegment, "/missing"],
        ]);

        if (!spaFallback) {
          expect((await app.fetch(new Request(`http://localhost${overLongSegment}`))).status).toBe(
            404,
          );
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it("applies configured security headers to static files and the SPA shell without changing static headers", async () => {
    const files = {
      "index.html": SPA_SHELL,
      "assets/app.js": 'console.log("asset app");',
    };
    const secured = await createStaticApp(files, true, {
      middlewares: [securityHeadersMiddleware({ contentSecurityPolicy: true })],
    });
    const plain = await createStaticApp(files);
    const requests = [
      ["/", "text/html"],
      ["/index.html", "text/html"],
      ["/assets/app.js", "*/*"],
      ["/settings/billing", "text/html,application/xhtml+xml"],
    ] as const;

    try {
      for (const [path, accept] of requests) {
        const request = () =>
          new Request(`http://localhost${path}`, { headers: { Accept: accept } });
        const securedResponse = await secured.app.fetch(request());
        const plainResponse = await plain.app.fetch(request());

        expect({ path, ...readSecurityHeaders(securedResponse) }).toEqual({
          path,
          ...CONFIGURED_SECURITY_HEADERS,
        });
        expect({ path, ...readSecurityHeaders(plainResponse) }).toEqual({
          path,
          frameOptions: null,
          contentTypeOptions: null,
          strictTransportSecurity: null,
          contentSecurityPolicy: null,
        });
        expect(await readStaticResponseContract(path, securedResponse)).toEqual(
          await readStaticResponseContract(path, plainResponse),
        );
      }
    } finally {
      await Promise.all([secured.fixture.cleanup(), plain.fixture.cleanup()]);
    }
  });

  it("applies configured security headers to conditional, HEAD and streamed static responses", async () => {
    const { app, fixture } = await createStaticApp(
      { "index.html": SPA_SHELL, "assets/app.js": 'console.log("asset app");' },
      true,
      {
        middlewares: [securityHeadersMiddleware({ contentSecurityPolicy: true })],
        listen: { staticStreamThresholdBytes: 0 },
      },
    );

    try {
      const streamed = await app.fetch(new Request("http://localhost/assets/app.js"));
      const etag = streamed.headers.get("etag") ?? "*";
      const notModified = await app.fetch(
        new Request("http://localhost/dashboard", {
          headers: { Accept: "text/html", "if-none-match": "*" },
        }),
      );
      const head = await app.fetch(
        new Request("http://localhost/assets/app.js", { method: "HEAD" }),
      );
      const conditionalAsset = await app.fetch(
        new Request("http://localhost/assets/app.js", { headers: { "if-none-match": etag } }),
      );

      expect(await streamed.text()).toBe('console.log("asset app");');
      expect(streamed.headers.get("content-length")).toBe("25");
      expect(notModified.status).toBe(304);
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("25");
      expect(await head.text()).toBe("");
      expect(conditionalAsset.status).toBe(304);
      expect(conditionalAsset.headers.get("etag")).toBe(etag);

      for (const response of [streamed, notModified, head, conditionalAsset]) {
        expect(readSecurityHeaders(response)).toEqual(CONFIGURED_SECURITY_HEADERS);
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("applies headers from wrapped security header middleware but not other global middleware", async () => {
    const securityHeaders = securityHeadersMiddleware({ frameOptions: "SAMEORIGIN" });
    const wrappedSecurityHeaders = declareSecurityMiddlewareCapabilities(
      async (ctx, next) => {
        ctx.res.headers["Cross-Origin-Opener-Policy"] = "same-origin";
        return securityHeaders(ctx, next);
      },
      ["security-headers"],
    );
    const unrelated: MiddlewareFunction = async (ctx, next) => {
      ctx.res.headers["X-Unrelated-Middleware"] = "applied";
      await next();
    };
    const { app, fixture } = await createStaticApp({ "index.html": SPA_SHELL }, true, {
      middlewares: [unrelated, wrappedSecurityHeaders],
    });

    try {
      const response = await app.fetch(
        new Request("http://localhost/settings/billing", { headers: { Accept: "text/html" } }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(response.headers.get("x-unrelated-middleware")).toBeNull();
    } finally {
      await fixture.cleanup();
    }
  });

  it("answers Problems and Responses thrown by security header middleware like controller routes", async () => {
    const securityHeaders = securityHeadersMiddleware();
    const guardedSecurityHeaders = declareSecurityMiddlewareCapabilities(
      async (ctx, next) => {
        if (ctx.req.path === "/blocked") {
          throw ProblemFactory.forbidden("static/blocked");
        }
        if (ctx.req.path === "/moved") {
          throw new Response(null, { status: 302, headers: { Location: "/" } });
        }
        return securityHeaders(ctx, next);
      },
      ["security-headers"],
    );
    const { app, fixture } = await createStaticApp({ "index.html": SPA_SHELL }, true, {
      middlewares: [securityHeaders, guardedSecurityHeaders],
    });

    try {
      const blocked = await app.fetch(
        new Request("http://localhost/blocked", { headers: { Accept: "text/html" } }),
      );
      const moved = await app.fetch(
        new Request("http://localhost/moved", { headers: { Accept: "text/html" } }),
      );

      expect(blocked.status).toBe(403);
      expect(blocked.headers.get("content-type")).toContain("application/problem+json");
      expect(await blocked.json()).toMatchObject({ code: "static/blocked", status: 403 });
      expect(moved.status).toBe(302);
      expect(moved.headers.get("location")).toBe("/");
      for (const response of [blocked, moved]) {
        expect(response.headers.get("x-frame-options")).toBe("DENY");
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("lets security header middleware read the static response status after next()", async () => {
    const statusAwareSecurityHeaders = declareSecurityMiddlewareCapabilities(
      async (ctx, next) => {
        await next();
        ctx.res.headers["X-Observed-Status"] = String(ctx.res.status);
      },
      ["security-headers"],
    );
    const { app, fixture } = await createStaticApp({ "index.html": SPA_SHELL }, true, {
      middlewares: [statusAwareSecurityHeaders],
    });

    try {
      const fresh = await app.fetch(new Request("http://localhost/"));
      const notModified = await app.fetch(
        new Request("http://localhost/", { headers: { "if-none-match": "*" } }),
      );

      expect(fresh.status).toBe(200);
      expect(fresh.headers.get("x-observed-status")).toBe("200");
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get("x-observed-status")).toBe("304");
    } finally {
      await fixture.cleanup();
    }
  });

  it("closes a streamed static file that security header middleware replaces after next()", async () => {
    // Larger than the stream buffers, so an unread file stays open until its stream is cancelled.
    const largeAsset = "a".repeat(4 * 1024 * 1024);
    const toWeb = vi.spyOn(Readable, "toWeb");
    const replacingSecurityHeaders = declareSecurityMiddlewareCapabilities(
      async (ctx, next) => {
        await next();
        if (ctx.req.path === "/assets/blocked.js") {
          throw ProblemFactory.forbidden("static/blocked");
        }
        if (ctx.req.path === "/assets/replaced.js") {
          return new Response("replaced", { status: 200 });
        }
        return undefined;
      },
      ["security-headers"],
    );
    const { app, fixture } = await createStaticApp(
      {
        "index.html": SPA_SHELL,
        "assets/blocked.js": largeAsset,
        "assets/replaced.js": largeAsset,
        "assets/served.js": largeAsset,
      },
      true,
      { middlewares: [replacingSecurityHeaders], listen: { staticStreamThresholdBytes: 0 } },
    );

    try {
      const blocked = await app.fetch(new Request("http://localhost/assets/blocked.js"));
      const replaced = await app.fetch(new Request("http://localhost/assets/replaced.js"));
      const served = await app.fetch(new Request("http://localhost/assets/served.js"));

      expect(blocked.status).toBe(403);
      expect(await replaced.text()).toBe("replaced");
      expect(await served.text()).toBe(largeAsset);

      const [blockedFile, replacedFile] = toWeb.mock.calls.map(([file]) => file);
      expect(toWeb).toHaveBeenCalledTimes(3);
      await vi.waitFor(() => {
        expect(blockedFile?.destroyed).toBe(true);
        expect(replacedFile?.destroyed).toBe(true);
      });
    } finally {
      toWeb.mockRestore();
      await fixture.cleanup();
    }
  });
});
