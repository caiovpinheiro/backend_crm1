/**
 * E0.6 — controle de fluxo com o adapter REAL de `@/lib/billing/stripe`
 * (sem mock): é o caminho de produção hoje (pacote `stripe` fora do
 * package.json) e o do rollback por remoção de `STRIPE_SECRET_KEY`.
 *
 * Ordem da rota: cabeçalho `stripe-signature` ausente → 400; Stripe
 * desligado (sem chave ou sem SDK) → 503, ANTES do HMAC (sem SDK não há
 * como verificar); só então HMAC (401), timestamp e `created` (400).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { _resetStripeAdapterForTests } from "@/lib/billing/stripe";

import { stripeRequest } from "./stripe-test-kit";
import { POST } from "../route";

const sdkInstalled = (() => {
  try {
    createRequire(import.meta.url).resolve("stripe");
    return true;
  } catch {
    return false;
  }
})();

const evt = {
  id: "evt_adapter",
  created: Math.floor(Date.now() / 1000),
  type: "customer.subscription.updated",
  data: { object: {} },
};

const savedKey = process.env.STRIPE_SECRET_KEY;

afterEach(() => {
  if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = savedKey;
  _resetStripeAdapterForTests();
});

describe("controle de fluxo com o adapter real", () => {
  it("sem cabeçalho stripe-signature → 400, antes de olhar o adapter", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    _resetStripeAdapterForTests();
    const res = await POST(
      new Request("http://localhost/api/webhooks/stripe", { method: "POST", body: "{}" }),
    );
    expect(res.status).toBe(400);
  });

  it("STRIPE_SECRET_KEY ausente (rollback operacional) → 503, nunca 2xx", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    _resetStripeAdapterForTests();
    const res = await POST(stripeRequest(evt));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "stripe disabled" });
  });

  it.skipIf(sdkInstalled)(
    "chave presente mas SDK `stripe` não instalado (produção hoje) → 503",
    async () => {
      process.env.STRIPE_SECRET_KEY = "sk_test_e06_dummy";
      _resetStripeAdapterForTests();
      const res = await POST(stripeRequest(evt));
      expect(res.status).toBe(503);
    },
  );
});

/**
 * Trava de "cobrança real desligada" (E0.6). Sem o pacote `stripe`, o adapter
 * é stub em TODO o app: webhook → 503 e `reportUsage` → no-op. Ligar
 * cobrança exige um PR que acrescente o pacote — este teste falha nesse PR
 * e obriga a decisão explícita (remover a trava junto, com ordem do dono).
 */
describe("trava: SDK `stripe` fora das dependências", () => {
  it("package.json e package-lock.json não trazem `stripe`", () => {
    const root = process.cwd();
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      expect(Object.keys(pkg[field] ?? {})).not.toContain("stripe");
    }
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as {
      packages?: Record<string, unknown>;
    };
    expect(Object.keys(lock.packages ?? {})).not.toContain("node_modules/stripe");
  });
});
