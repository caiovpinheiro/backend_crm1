/**
 * E0.6 — operação distribuída com REDIS REAL e duas réplicas da rota.
 *
 * Cada réplica é uma instância própria dos módulos (`vi.resetModules`): rota,
 * cliente Redis e fallback em memória separados, como dois processos. As duas
 * falam com o mesmo Redis e o mesmo Postgres. Só roda com Postgres E Redis
 * locais (`DATABASE_URL` e `E06_REDIS_URL` em localhost); senão, skip.
 *
 * Cobre: SET NX real entre réplicas (409), TTL da reserva e da marca, marca
 * vista pela outra réplica, liberação da reserva em falha só pelo dono, e
 * reserva expirada no Redis com o banco segurando o efeito único.
 */
import { randomBytes } from "node:crypto";

import IORedis from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  hostnameFromConnectionUrl,
  isDigitalOceanManagedHost,
} from "@/lib/warn-public-do-managed-hosts";

import { dbFaultKit } from "./stripe-db-kit";
import { fakeStripeAdapter, stripeRequest } from "./stripe-test-kit";

function isLocal(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const REDIS_URL = process.env.E06_REDIS_URL;
const LOCAL = isLocal(process.env.DATABASE_URL) && isLocal(REDIS_URL);

vi.mock("@/lib/billing/stripe", () => ({
  getStripeAdapter: async () => fakeStripeAdapter(() => Math.floor(Date.now() / 1000)),
}));

const sfx = randomBytes(4).toString("hex");
const orgIds: string[] = [];
type Db = typeof import("@/lib/prisma-base")["prismaBase"];
type Post = typeof import("../route")["POST"];

let db: Db;
let replica1: Post;
let replica2: Post;
let redis: IORedis;
let kit: ReturnType<typeof dbFaultKit>;
const dbs: Db[] = [];

async function loadReplica(): Promise<Post> {
  vi.resetModules();
  const cacheMod = await import("@/lib/cache");
  expect(await cacheMod.waitUntilCacheReady(5_000)).toBe(true);
  const prismaMod = await import("@/lib/prisma-base");
  dbs.push(prismaMod.prismaBase);
  return (await import("../route")).POST;
}

async function newOrg(): Promise<string> {
  const n = orgIds.length;
  const org = await db.organization.create({
    data: { name: `E06 RD ${sfx} ${n}`, slug: `e06-rd-${sfx}-${n}` },
  });
  orgIds.push(org.id);
  return org.id;
}

const evtId = (name: string) => `evt_rd_${name}_${sfx}`;
const appliedKey = (id: string) => `cache:stripe:event:v2:${id}:applied`;
const reservationKey = (id: string) => `cache:stripe:event:v2:${id}:processing`;

function subEvent(eventId: string, org: string) {
  return {
    id: eventId,
    created: 1_700_000_100,
    type: "customer.subscription.updated",
    data: {
      object: {
        id: `sub_${org}`,
        status: "active",
        customer: `cus_${org}`,
        current_period_start: 1_700_000_000,
        current_period_end: 1_702_000_000,
        cancel_at_period_end: false,
        metadata: { organization_id: org, plan_key: "pro" },
      },
    },
  };
}

describe.skipIf(!LOCAL)("webhook Stripe — Redis real, duas réplicas", () => {
  beforeAll(async () => {
    process.env.REDIS_CACHE_URL = REDIS_URL;
    redis = new IORedis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    replica1 = await loadReplica();
    replica2 = await loadReplica();
    db = dbs[0];
    kit = dbFaultKit(db, "rd");
    await kit.install();
  });

  afterAll(async () => {
    if (!db) return;
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
    await kit.uninstall();
    const keys = await redis.keys(`cache:stripe:event:v2:evt_rd_*_${sfx}:*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
    for (const d of dbs) await d.$disconnect();
    delete process.env.REDIS_CACHE_URL;
  });

  it("entregas simultâneas em réplicas diferentes: SET NX real → 409 na outra; marca e TTLs no Redis", async () => {
    const org = await newOrg();
    const id = evtId("conc");
    await kit.configure(org, { sleepMs: 800 });

    const a = replica1(stripeRequest(subEvent(id, org)));
    await kit.waitEffectInFlight(org);
    const pttl = await redis.pttl(reservationKey(id));
    expect(pttl).toBeGreaterThan(0);
    expect(pttl).toBeLessThanOrEqual(60_000);
    const b = await replica2(stripeRequest(subEvent(id, org)));
    expect(b.status).toBe(409);
    expect(await (await a).json()).toEqual({ ok: true });

    // Marca pós-commit visível para a OUTRA réplica; reserva apagada.
    expect(await redis.exists(reservationKey(id))).toBe(0);
    const ttl = await redis.ttl(appliedKey(id));
    expect(ttl).toBeGreaterThan(7 * 24 * 3600 - 60);
    const retry = await replica2(stripeRequest(subEvent(id, org)));
    expect(await retry.json()).toEqual({ ok: true, deduped: true });
    expect(await kit.effects(org)).toBe(1);
  });

  it("falha numa réplica solta a própria reserva no Redis; a outra aplica uma vez", async () => {
    const org = await newOrg();
    const id = evtId("fail");
    await kit.configure(org, { failTimes: 1 });

    expect((await replica1(stripeRequest(subEvent(id, org)))).status).toBe(500);
    expect(await redis.exists(reservationKey(id))).toBe(0);
    expect(await redis.exists(appliedKey(id))).toBe(0);
    expect(await (await replica2(stripeRequest(subEvent(id, org)))).json()).toEqual({ ok: true });
    expect(await kit.effects(org)).toBe(1);
  });

  it("reserva expira no Redis com a 1ª réplica ainda no banco: a 2ª entra e o banco segura o efeito único", async () => {
    const org = await newOrg();
    const id = evtId("expire");
    await kit.configure(org, { sleepMs: 800 });

    const a = replica1(stripeRequest(subEvent(id, org)));
    await kit.waitEffectInFlight(org);
    const tokenA = await redis.get(reservationKey(id));
    await redis.del(reservationKey(id)); // = TTL estourou
    const b = replica2(stripeRequest(subEvent(id, org)));
    // Espera a 2ª réplica pegar a reserva (token diferente).
    let tokenB: string | null = null;
    for (let i = 0; i < 100 && (!tokenB || tokenB === tokenA); i++) {
      tokenB = await redis.get(reservationKey(id));
      if (!tokenB || tokenB === tokenA) await new Promise((r) => setTimeout(r, 10));
    }
    expect(tokenB).toBeTruthy();
    expect(tokenB).not.toBe(tokenA);
    const [ra, rb] = await Promise.all([a, b]);
    const bodies = [await ra.json(), await rb.json()];
    expect(bodies).toContainEqual({ ok: true });
    expect(bodies).toContainEqual({ ok: true, alreadyApplied: true });
    expect(await kit.effects(org)).toBe(1);
    expect(await redis.exists(appliedKey(id))).toBe(1);
  });

  it("marca v1 no Redis real não é consultada", async () => {
    const org = await newOrg();
    const id = evtId("v1");
    await kit.configure(org, {});
    await redis.set(`cache:stripe:event:${id}`, "true", "EX", 60);
    expect(await (await replica1(stripeRequest(subEvent(id, org)))).json()).toEqual({ ok: true });
    expect(await kit.effects(org)).toBe(1);
    await redis.del(`cache:stripe:event:${id}`);
  });
});
