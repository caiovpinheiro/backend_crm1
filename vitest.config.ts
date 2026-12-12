import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    // A trava de última milha (`lib/outbound-guard`) vem LIGADA em produção.
    // Nos testes dos outros módulos ela fica desligada para que envios
    // repetidos de propósito não se bloqueiem entre si; `outbound-guard*.test.ts`
    // religa com `vi.stubEnv`.
    env: { OUTBOUND_GUARD_DISABLED: "1" },
    include: ["src/**/*.test.ts"],
    // Mocka `@/lib/prisma-base` por padrão (banco vazio) — elimina os
    // "Unhandled Rejection" do query engine em testes que importam serviços
    // sem mockar o Prisma. Um `vi.mock` no próprio teste tem precedência.
    setupFiles: [
      "./src/test-setup/integration-pg-env.ts",
      "./src/test-setup/mock-prisma-base.ts",
      "./src/test-setup/mock-outbound-decision.ts",
    ],
  },
});
