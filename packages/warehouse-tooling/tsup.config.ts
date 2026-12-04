import { defineConfig } from "tsup";
export default defineConfig({
  entry: ["src/index.ts", "src/planning.ts", "src/apply.ts"],
  format: ["esm"],
  clean: true,
  dts: true,
  noExternal: [/^@croco\/(?!problems-core$)/],
  target: "node24",
});
