/**
 * T9: opt-out do contato contra Postgres REAL (condicionais por data, corrida,
 * isolamento por organização). Dados sintéticos; nenhum texto de cliente.
 *
 * Só roda com INTEGRATION_PG=1 e DATABASE_URL em localhost com nome `_test`
 * (CI: integration-postgres.yml). Sem isso, skip (skip não é validação).
 * Local: createdb crm_optout_test; DATABASE_URL=postgresql://<user>@localhost:5432/crm_optout_test \
 *   npx prisma db push --skip-generate; INTEGRATION_PG=1 DATABASE_URL=... npx vitest run src/lib/contact-optout.integration.test.ts
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isIntegrationPgSafeUrl } from "@/test-setup/integration-pg-env";

const ENABLED = process.env.INTEGRATION_PG === "1" && isIntegrationPgSafeUrl(process.env.DATABASE_URL);

vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async () => undefined) }));

const sfx = randomBytes(4).toString("hex");
const T0 = new Date("2026-12-11T10:00:00Z");
const T1 = new Date("2026-12-11T11:00:00Z");
const T2 = new Date("2026-12-11T12:00:00Z");

describe.skipIf(!ENABLED)("opt-out do contato — Postgres real (T9)", () => {
  let db: typeof import("@/lib/prisma-base").prismaBase;
  let mod: typeof import("@/lib/contact-optout");
  const ids: Record<string, string> = {};
  let seq = 0;

  async function newContact(org: string) {
    seq += 1;
    return (await db.contact.create({ data: { organizationId: org, number: seq, name: `c-${seq}-${sfx}` } as never, select: { id: true } })).id;
  }

  beforeAll(async () => {
    ({ prismaBase: db } = await import("@/lib/prisma-base"));
    mod = await import("@/lib/contact-optout");
    ids.orgA = (await db.organization.create({ data: { name: `OO-A ${sfx}`, slug: `oo-a-${sfx}` }, select: { id: true } })).id;
    ids.orgB = (await db.organization.create({ data: { name: `OO-B ${sfx}`, slug: `oo-b-${sfx}` }, select: { id: true } })).id;
  });

  afterAll(async () => {
    if (!db) return;
    await db.organization.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB].filter(Boolean) } } });
  });

  it("gravação atrasada não desfaz reversão mais nova; pedido mais novo reativa", async () => {
    const ct = await newContact(ids.orgA);
    const base = { organizationId: ids.orgA, contactId: ct };
    expect(await mod.recordContactOptOut({ ...base, source: "human", eventAt: T0 })).toBe(true);
    expect(await mod.revokeContactOptOut({ ...base, source: "client", eventAt: T2 })).toBe(true);
    // gravação da IA atrasada, com a hora da mensagem do cliente (T1 < T2)
    expect(await mod.recordContactOptOut({ ...base, source: "ai", eventAt: T1 })).toBe(false);
    expect(await mod.readContactOptOut(ids.orgA, ct)).toMatchObject({ optedOut: false });
    expect(await mod.recordContactOptOut({ ...base, source: "ai", eventAt: new Date("2026-12-11T13:00:00Z") })).toBe(true);
    expect(await mod.readContactOptOut(ids.orgA, ct)).toMatchObject({ optedOut: true, source: "ai" });
  });

  it("N-B: um segundo pedido de parar, com o bloqueio já ativo, não altera a data original do registro", async () => {
    const ct = await newContact(ids.orgA);
    const base = { organizationId: ids.orgA, contactId: ct };
    expect(await mod.recordContactOptOut({ ...base, source: "human", eventAt: T0 })).toBe(true);
    expect(await mod.recordContactOptOut({ ...base, source: "ai", eventAt: T2 })).toBe(false);
    expect(await mod.readContactOptOut(ids.orgA, ct)).toMatchObject({ optedOut: true, optedOutAt: T0, source: "human" });
  });

  it("empate vence o bloqueio e reversão mais velha que o pedido não vale", async () => {
    const ct = await newContact(ids.orgA);
    const base = { organizationId: ids.orgA, contactId: ct };
    await mod.recordContactOptOut({ ...base, source: "human", eventAt: T1 });
    expect(await mod.revokeContactOptOut({ ...base, source: "client", eventAt: T1 })).toBe(false);
    expect(await mod.revokeContactOptOut({ ...base, source: "client", eventAt: T0 })).toBe(false);
    expect(await mod.readContactOptOut(ids.orgA, ct)).toMatchObject({ optedOut: true });
  });

  it("duas gravações simultâneas geram 1 linha", async () => {
    const ct = await newContact(ids.orgA);
    const r = await Promise.all([1, 2, 3].map(() => mod.recordContactOptOut({ organizationId: ids.orgA, contactId: ct, source: "ai", eventAt: T0 })));
    expect(r.filter(Boolean)).toHaveLength(1);
    expect(await db.contactProactiveOptOut.count({ where: { organizationId: ids.orgA, contactId: ct } })).toBe(1);
  });

  it("isolamento por organização: o pedido de uma não vale na outra", async () => {
    const ct = await newContact(ids.orgA);
    await mod.recordContactOptOut({ organizationId: ids.orgA, contactId: ct, source: "human", eventAt: T0 });
    expect(await mod.readContactOptOut(ids.orgB, ct)).toMatchObject({ optedOut: false });
  });

  it("excluir o contato apaga o registro em cascata", async () => {
    const ct = await newContact(ids.orgA);
    await mod.recordContactOptOut({ organizationId: ids.orgA, contactId: ct, source: "human", eventAt: T0 });
    await db.contact.delete({ where: { id: ct } });
    expect(await db.contactProactiveOptOut.count({ where: { contactId: ct } })).toBe(0);
  });
});
