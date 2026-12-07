/**
 * Kit dos testes do webhook Stripe (E0.6): assinatura no formato do Stripe
 * (`t=<unix>,v1=<hmac-sha256("t.body")>`), adapter falso que confere essa
 * assinatura e um cache falso com SET NX/TTL, relógio controlável e
 * injeção de falha — o mesmo contrato que a rota usa de `@/lib/cache`.
 */
import { createHmac } from "node:crypto";

export const TEST_SECRET = "whsec_test_e06";

export function sign(body: string, tSec: number, secret = TEST_SECRET): string {
  const v1 = createHmac("sha256", secret).update(`${tSec}.${body}`).digest("hex");
  return `t=${tSec},v1=${v1}`;
}

export function fakeStripeAdapter(nowSec: () => number) {
  return {
    enabled: true,
    async reportUsage() {},
    async retrieveSubscription() {
      return null;
    },
    verifyWebhook(rawBody: string, signature: string) {
      const parts = Object.fromEntries(
        signature.split(",").map((p) => p.split("=", 2) as [string, string]),
      );
      const t = Number(parts.t);
      const expected = createHmac("sha256", TEST_SECRET)
        .update(`${parts.t}.${rawBody}`)
        .digest("hex");
      if (!parts.v1 || parts.v1 !== expected) throw new Error("No signatures found matching");
      // Como o SDK: tolerância padrão de 300 s.
      if (Math.abs(nowSec() - t) > 300) throw new Error("Timestamp outside the tolerance zone");
      return JSON.parse(rawBody) as { type: string; data: unknown };
    },
  };
}

export class FakeCache {
  store = new Map<string, { value: unknown; expiresAt: number }>();
  now = () => Date.now();
  /** Quando true, `set` "perde" a escrita (Redis caiu / processo morreu antes). */
  dropSets = false;
  /** Quando true, `del` não apaga (processo morreu antes de soltar a reserva). */
  dropDels = false;
  /** Quando true, `tryClaim` sempre ganha (Redis fora, cada réplica com a própria memória). */
  claimAlwaysWins = false;

  private live(key: string) {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.store.delete(key);
      return undefined;
    }
    return hit;
  }

  api = {
    get: async <T>(key: string): Promise<T | undefined> => this.live(key)?.value as T | undefined,
    getText: async (key: string): Promise<string | undefined> => {
      const v = this.live(key)?.value;
      return typeof v === "string" ? v : undefined;
    },
    set: async (key: string, value: unknown, ttlSec = 60): Promise<void> => {
      if (this.dropSets) return;
      this.store.set(key, { value, expiresAt: this.now() + ttlSec * 1000 });
    },
    del: async (...keys: string[]): Promise<void> => {
      if (this.dropDels) return;
      for (const k of keys) this.store.delete(k);
    },
    tryClaim: async (key: string, ttlSec: number, value = "1"): Promise<boolean> => {
      if (this.claimAlwaysWins) return true;
      if (this.live(key)) return false;
      this.store.set(key, { value, expiresAt: this.now() + ttlSec * 1000 });
      return true;
    },
  };
}

export function stripeRequest(event: object, opts: { tSec?: number; signature?: string } = {}) {
  const body = JSON.stringify(event);
  const t = opts.tSec ?? Math.floor(Date.now() / 1000);
  return new Request("http://localhost/api/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": opts.signature ?? sign(body, t) },
    body,
  });
}
