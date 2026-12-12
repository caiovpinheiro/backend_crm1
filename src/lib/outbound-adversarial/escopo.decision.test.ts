/**
 * Adversarial: cadeia de escopos e origens que não enviam ao contato.
 *
 * N4: o escopo interno NUNCA afrouxa o externo. "Massa" fica preso até o fim e vale sempre a
 *     finalidade mais restritiva da cadeia (campanha -> agent_template, inatividade -> agent_template).
 * N3: aviso a gestor, grupo e encaminhamento não carregam o contato do cliente como destino: o
 *     destino real do payload decide (o gestor recebe, o cliente bloqueado continua protegido).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { currentProactiveSendScope, NON_CONTACT_ORIGINS, proactivePayloadMark, withProactiveSendScope } from "@/lib/proactive-send-guard";
import { as, expectBlocked, expectSent, nested, ORG, setupKit, teardownKit, template, text, type Kit } from "@/test-setup/outbound-adversarial-kit";
import { inOrg } from "@/test-setup/outbound-harness";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_mkt: "MARKETING", tpl_util: "UTILITY" });
});
afterEach(() => teardownKit());

describe("N4: o escopo interno nunca afrouxa o externo", () => {
  it("campanha -> agent_template UTILITY (negócio ganho, cliente na janela, vínculo atual): barrado na última etapa", async () => {
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => nested([["campaign"], ["agent_template"]], template(k, "tpl_util")));
    await expectBlocked(k, () => nested([["campaign"], ["agent_template"]], text(k)));
    await expectBlocked(k, () => nested([["campaign"], ["agent_flow"]], text(k)));
    await expectBlocked(k, () => nested([["campaign"], ["missed_call_offer"]], template(k, "tpl_util")));
  });
  it("inatividade -> agent_template: texto e modelo MARKETING barrados (finalidade da cadeia = proativa); UTILITY só pelo vínculo atual", async () => {
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => nested([["inactivity"], ["agent_template"]], text(k)));
    await expectBlocked(k, () => nested([["inactivity"], ["agent_template"]], template(k, "tpl_mkt")));
    // Sem vínculo atual (só negócio ganho): UTILITY barrado, como o escopo externo exige.
    k.world.w.messages.length = 0;
    await expectBlocked(k, () => nested([["inactivity"], ["agent_template"]], template(k, "tpl_util")));
  });
  it("massa preso até o fim: campanha -> automação -> agent_template -> agent_flow", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => nested([["campaign"], ["automation"], ["agent_template"], ["agent_flow"]], template(k, "tpl_util")));
    await expectBlocked(k, () => nested([["automation", { massa: true }], ["agent_template"]], template(k, "tpl_util")));
  });
  it("o contrário também: resposta (agent_template) com campanha aberta por dentro é massa", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => nested([["agent_template"], ["campaign"]], text(k)));
  });
  it("agenda de reativação (régua) -> agent_template: proativa; com pedido do cliente verificado: resposta", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => nested([["agenda"], ["agent_template"]], text(k)));
    k.world.agenda({ id: "ag-1", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(0.5) });
    await expectSent(k, () => nested([["agenda", { requestRef: { kind: "agenda_scheduled", id: "ag-1" } }], ["agent_template"]], text(k)));
  });
  it("pedido do cliente herdado não é verificável por outro contato: referência forjada barra mesmo dentro de agent_template", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => nested([["agenda", { requestRef: { kind: "agenda_scheduled", id: "forjado" } }], ["agent_template"]], text(k)));
  });
  it("controle: agent_template sozinho (sem escopo externo) continua resposta e sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectSent(k, () => as("agent_template", text(k)));
  });
  it("fila: o carimbo leva a restrição herdada, e o consumidor reabre o escopo com ela (campanha -> agent_template)", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    let mark: ReturnType<typeof proactivePayloadMark>;
    await nested([["campaign"], ["agent_template"]], async () => {
      mark = proactivePayloadMark(ORG);
    });
    expect(mark!).toMatchObject({ origin: "agent_template", floor: "massa" });
    // Consumidor: só sabe o carimbo.
    await expectBlocked(k, () => inOrg(() => withProactiveSendScope(mark!.origin, text(k), ORG, undefined, { floor: mark!.floor })));
    // Sem a restrição herdada no carimbo (o defeito), a resposta passaria: prova de que o carimbo importa.
    await expectSent(k, () => inOrg(() => withProactiveSendScope("agent_template", text(k), ORG)));
  });
  it("escopo da MESMA origem herda o que o externo carrega (massa, pedido) e não solta nada", async () => {
    await withProactiveSendScope("automation", async () => {
      await withProactiveSendScope("automation", async () => {
        expect(currentProactiveSendScope()).toMatchObject({ origin: "automation", massa: true });
      });
    }, ORG, null, { massa: true });
  });
});

describe("N3: aviso a gestor, grupo e encaminhamento não carregam o contato do cliente", () => {
  const MANAGER = "+5511977776666";
  it("lista das origens que não enviam ao contato", () => {
    expect([...NON_CONTACT_ORIGINS].sort()).toEqual(["email_rule_forward", "group_send", "stakeholder_notify"]);
  });
  for (const origin of ["stakeholder_notify", "group_send", "email_rule_forward"] as const) {
    it(`${origin} com o cliente do negócio bloqueado no escopo: o gestor recebe (modelo e texto)`, async () => {
      await expectSent(k, () => as(origin, template(k, "tpl_mkt", MANAGER), undefined, k.blocked.id));
      await expectSent(k, () => as(origin, text(k, MANAGER), undefined, k.blocked.id));
    });
    it(`${origin}: o contato do cliente não fica no escopo nem no carimbo da fila`, async () => {
      await as(origin, async () => {
        expect(currentProactiveSendScope()?.contactId).toBeUndefined();
        expect(proactivePayloadMark(ORG)?.contactId).toBeUndefined();
      }, undefined, k.blocked.id);
    });
    it(`${origin}: se o DESTINO real for o do cliente bloqueado, continua barrado (o destino decide)`, async () => {
      await expectBlocked(k, () => as(origin, template(k, "tpl_mkt"), undefined, k.blocked.id));
      await expectBlocked(k, () => as(origin, text(k), undefined, "outro-id"));
    });
  }
  it("origem que envia ao contato (automação) mantém o contato no escopo e barra", async () => {
    await expectBlocked(k, () => as("automation", template(k, "tpl_mkt", MANAGER), undefined, k.blocked.id));
  });
});
