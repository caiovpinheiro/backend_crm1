/**
 * Adversarial: API externa (token). Toda chamada por token é proativa (origem
 * `api_external`, aberta pelo código do sistema): texto dentro da janela
 * também é barrado. Modelo operacional exige vínculo verificável.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { precheckOutbound } from "@/lib/outbound-decision";
import { as, expectBlocked, expectHeld, expectSent, ORG, PHONE, setupKit, teardownKit, template, text, type Kit } from "@/test-setup/outbound-adversarial-kit";
import { inOrg } from "@/test-setup/outbound-harness";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_mkt: "MARKETING", tpl_util: "UTILITY", tpl_auth: "AUTHENTICATION" });
});
afterEach(() => teardownKit());

const api = (fn: () => Promise<unknown>) => as("api_external", fn);

describe("API: texto", () => {
  it("contato bloqueado, sem mensagem do cliente: barrado", async () => {
    await expectBlocked(k, () => api(text(k)));
  });
  it("mesmo com o cliente escrevendo há 1 h: a API é proativa, barrado (não se disfarça de resposta)", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => api(text(k)));
  });
  it("rota que esquece o contato (escopo sem contactId): o destino ainda barra, em qualquer formato do telefone", async () => {
    for (const to of [PHONE, "5511987654321", "+55 (11) 9 8765-4321", "551187654321"]) {
      await expectBlocked(k, () => api(text(k, to)));
    }
  });
  it("contato duplicado com o mesmo telefone: barra se qualquer um estiver bloqueado", async () => {
    k.world.contact({ id: "ct-dup", phone: "5511987654321" });
    await expectBlocked(k, () => api(text(k, "5511987654321")));
  });
  it("mesmo sufixo de 8 dígitos com outro DDD NÃO é o mesmo contato: sai", async () => {
    await expectSent(k, () => api(text(k, "+5521987654321")));
  });
  it("contato sem registro de bloqueio: sai, com exatamente uma consulta", async () => {
    k.world.contact({ id: "ct-livre", phone: "+5531988887777" });
    const before = k.world.w.reads.lookup;
    await expectSent(k, () => api(text(k, "+5531988887777")));
    expect(k.world.w.reads.lookup - before).toBe(1);
  });
  it("outra organização com o mesmo telefone bloqueado não barra esta", async () => {
    k.world.w.optouts.length = 0;
    k.world.w.contacts.length = 0;
    const other = k.world.contact({ id: "ct-o2", phone: PHONE, organizationId: "org-2" });
    k.world.block(other.id, { organizationId: "org-2" });
    await expectSent(k, () => api(text(k)));
  });
});

describe("API: modelo", () => {
  it("MARKETING: barrado; UTILITY sem vínculo: barrado; AUTHENTICATION: barrado", async () => {
    for (const t of ["tpl_mkt", "tpl_util", "tpl_auth"]) await expectBlocked(k, () => api(template(k, t)));
  });
  it("UTILITY com negócio ganho: NÃO é vínculo, barrado; mensagem comum do cliente depois do bloqueio (ok, 1 h, 3 dias) também NÃO libera", async () => {
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    await expectBlocked(k, () => api(template(k, "tpl_util")));
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    k.world.inbound(k.conv.id, { hoursAgo: 72, content: "ok" });
    await expectBlocked(k, () => api(template(k, "tpl_util")));
  });
  it("categoria vinda do corpo da requisição não existe: o ponto de saída só confia na Graph", async () => {
    k.meta.setCategories({ tpl_util: "MARKETING" });
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => api(template(k, "tpl_util")));
  });
});

describe("API: falha segura", () => {
  it("consulta fora do ar: retém (423 na rota), nada sai", async () => {
    k.world.w.fail.add("lookup");
    await expectHeld(k, () => api(text(k)), "read_failed");
  });
  it("tabela ausente (P2021) é falha de consulta, não ausência de bloqueio", async () => {
    k.world.w.fail.add("lookup");
    await expectHeld(k, () => api(template(k, "tpl_mkt")), "read_failed");
  });
  it("falha ao verificar vínculo: UTILITY retida, não presume operacional", async () => {
    k.world.w.fail.add("link");
    await expectHeld(k, () => api(template(k, "tpl_util")), "read_failed");
  });
  it("pré-checagem das rotas: 409 com o contato bloqueado, 423 com falha de consulta, nota/nada não consulta", async () => {
    const pre = (extra: object = {}) =>
      inOrg(() => precheckOutbound({ point: "manual", destination: { contactId: k.blocked.id }, content: { kind: "livre" }, organizationId: ORG, channelId: "ch-1", ...extra }));
    expect(await pre()).toMatchObject({ ok: false, status: 409, code: "CONTACT_OPTED_OUT" });
    k.world.w.fail.add("lookup");
    expect(await pre()).toMatchObject({ ok: false, status: 423 });
  });
});
