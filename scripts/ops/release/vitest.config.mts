import { defineConfig } from "vitest/config";

/** Config própria: os testes de scripts/ops/release não entram no `include` do vitest da raiz. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["scripts/ops/release/**/*.test.ts"],
    root: new URL("../../../", import.meta.url).pathname,
  },
});
