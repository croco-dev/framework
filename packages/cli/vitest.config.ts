import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const currentDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@croco/architecture-policy": resolve(currentDir, "../architecture-policy/src/index.ts"),
      "@croco/auth-core": resolve(currentDir, "../auth-core/src/index.ts"),
      "@croco/diagnostics-core": resolve(currentDir, "../diagnostics-core/src/index.ts"),
      "@croco/execution-core": resolve(currentDir, "../execution-core/src/index.ts"),
      "@croco/migration-runner": resolve(currentDir, "../migration-runner/src/index.ts"),
      "@croco/openapi-spec": resolve(currentDir, "../openapi-spec/src/index.ts"),
      "@croco/problems-core": resolve(currentDir, "../problems-core/src/index.ts"),
      "@croco/protocols-core": resolve(currentDir, "../protocols-core/src/index.ts"),
      "@croco/protocols-rest": resolve(currentDir, "../protocols-rest/src/index.ts"),
      "@croco/rpc-codegen": resolve(currentDir, "../rpc-codegen/src/index.ts"),
      "@croco/transports-http": resolve(currentDir, "../transports-http/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    maxWorkers: 1,
    include: ["src/**/*.test.ts", "src/**/*.spec.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    testTimeout: 10000,
  },
});
