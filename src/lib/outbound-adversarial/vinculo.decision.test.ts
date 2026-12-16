/**
 * Adversarial: vínculos operacionais (modelo UTILITY com bloqueio ativo).
 *
 * Decisão do dono (12/12): NÃO há liberação automática de modelo de utilidade por prazo depois de
 * qualquer mensagem do cliente ("ok", pergunta, mídia). O que libera envio a contato bloqueado é só:
 *   (a) RESPOSTA legítima no contexto de resposta (mesma empresa, contato, conversa ativa, canal, dentro
 *       da janela), por pessoa, IA, automação pertinente ou API, inclusive modelo UTILITY;
 *   (b) OPERACIONAL com o vínculo L2 (pedido do próprio cliente em execução, conferido no banco).
 * Todo o resto é PROATIVO. A definição de "vínculo ativo" configurável por empresa é decisão futura.
 *
 * D2: mensagem comum depois do bloqueio não libera UTILITY por nenhuma origem, em nenhum prazo.
 * D2b: o contexto de resposta continua liberando a resposta legítima (texto e UTILITY).
 * B1b: negócio ganho (ontem, há 6 meses, há 2 anos) NÃO autoriza UTILITY.
 * L2: pedido do próprio cliente em execução, criado DEPOIS do bloqueio, com inbound nas 24 h anteriores.
 */
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import type { OperationalLink } from "@/lib/outbound-facts";
import { as, asApiReply, expectBlocked, expectHeld, expectSent, ORG, setupKit, teardownKit, template, text, type Kit } from "@/test-setup/outbound-adversarial-kit";
import { harnessState } from "@/test-setup/outbound-harness";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_util: "UTILITY", tpl_mkt: "MARKETING" });
});
afterEach(() => teardownKit());

const emissores = {
  "mensagem agendada": () => as("scheduled_message", template(k, "tpl_util")),
  "API externa": () => as("api_external", template(k, "tpl_util")),
  "automação (gatilho de etapa)": () => as("automation", template(k, "tpl_util")),
  "inatividade": () => as("inactivity", template(k, "tpl_util")),
  "campanha (automação em massa)": () => as("automation", template(k, "tpl_util"), { massa: true }),
} as const;
const origens = Object.entries(emissores);

/** Todas as origens barradas, uma a uma, sem chamada ao provedor. */
async function expectAllBlocked(): Promise<void> {
  for (const [nome, send] of origens) await expect(expectBlocked(k, send), nome).resolves.toBeUndefined();
}

describe("D2: mensagem comum depois do bloqueio NÃO libera UTILITY (nenhum prazo residual)", () => {
  it("\"ok\" depois do bloqueio: barrado em todas as origens", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    await expectAllBlocked();
  });
  it("pergunta (\"qual o horário?\") depois do bloqueio: barrado em todas as origens", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "qual o horário?" });
    await expectAllBlocked();
  });
  it("mídia e marcador (\"[áudio]\", \"[imagem]\", vazio, nulo) depois do bloqueio: barrado em todas as origens", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 5, content: "[áudio]" });
    k.world.inbound(k.conv.id, { hoursAgo: 4, content: "[imagem]" });
    k.world.inbound(k.conv.id, { hoursAgo: 3, content: "" });
    k.world.inbound(k.conv.id, { hoursAgo: 2, content: null });
    await expectAllBlocked();
  });
  it("mensagem comum com 1 h, 3 dias e 6 dias de idade (bloqueio de 10 dias): barrado em todos os casos", async () => {
    k.world.w.optouts[0]!.optedOutAt = k.world.hoursAgo(24 * 10);
    for (const horas of [1, 24 * 3, 24 * 6]) {
      k.world.w.messages.length = 0;
      k.world.inbound(k.conv.id, { hoursAgo: horas, content: "ok" });
      await expectAllBlocked();
    }
  });
  it("mensagem comum seguida de novo \"pare de mandar\": barrado", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 20, content: "ok" });
    k.world.inbound(k.conv.id, { hoursAgo: 3, content: "Pare de mandar mensagem, por favor" });
    await expectAllBlocked();
  });
  it("mensagem comum em conversa ENCERRADA ou de OUTRO canal (1 h): barrado", async () => {
    const closed = k.world.conversation({ contactId: k.blocked.id, status: "RESOLVED" });
    k.world.inbound(closed.id, { hoursAgo: 1, content: "ok" });
    k.world.channel({ id: "ch-2" });
    const c2 = k.world.conversation({ contactId: k.blocked.id, channelId: "ch-2" });
    k.world.inbound(c2.id, { hoursAgo: 1, content: "ok", channelId: "ch-2" });
    await expectAllBlocked();
  });
  it("campanha com UTILITY e mensagem comum: barrada (massa é sempre comercial)", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    await expectBlocked(k, emissores["campanha (automação em massa)"]);
  });
  it("negócio ganho com mensagem comum: barrado", async () => {
    k.world.deal({ contactId: k.blocked.id, status: "WON", closedAt: k.world.hoursAgo(24) });
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    await expectAllBlocked();
  });
});

describe("D2b: o contexto de resposta continua liberando a resposta legítima (texto e UTILITY)", () => {
  const repliers: Array<[string, () => Promise<unknown>]> = [
    ["pessoa (também automação reativa pertinente)", () => as("pessoa", template(k, "tpl_util"))],
    ["agente de IA (agent_template)", () => as("agent_template", template(k, "tpl_util"))],
    ["agente de IA (agent_flow)", () => as("agent_flow", template(k, "tpl_util"))],
    ["API com resposta declarada à conversa", () => asApiReply(k.conv.id, template(k, "tpl_util"))],
  ];
  for (const [nome, send] of repliers) {
    it(`${nome}: cliente escreveu há 1 h na conversa ativa do canal: UTILITY sai como resposta`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
      await expectSent(k, send);
    });
    it(`${nome}: a mesma resposta com a mensagem de 25 h, 3 dias ou 6 dias: barrada`, async () => {
      for (const horas of [25, 24 * 3, 24 * 6]) {
        k.world.w.messages.length = 0;
        k.world.inbound(k.conv.id, { hoursAgo: horas, content: "ok" });
        await expectBlocked(k, send);
      }
    });
  }
  it("texto livre por pessoa, IA e API (resposta declarada) na janela: sai; a resposta NÃO cria autorização para o envio proativo seguinte", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    await expectSent(k, () => as("pessoa", text(k)));
    await expectSent(k, () => as("agent_flow", text(k)));
    await expectSent(k, () => asApiReply(k.conv.id, text(k)));
    await expectAllBlocked();
  });
  it("API com resposta declarada a OUTRA conversa (de outro contato) para o destino bloqueado: barrado", async () => {
    const other = k.world.contact({ id: "ct-outro", phone: "+5521955554444" });
    const otherConv = k.world.conversation({ contactId: other.id });
    k.world.inbound(otherConv.id, { hoursAgo: 1, content: "ok" });
    await expectBlocked(k, () => asApiReply(otherConv.id, template(k, "tpl_util")));
    await expectBlocked(k, () => asApiReply(otherConv.id, text(k)));
  });
});

describe("B1b: negócio ganho NÃO autoriza envio operacional (decisão do dono, 11/12)", () => {
  const idades: Array<[string, number]> = [
    ["ontem", 24],
    ["há 6 meses", 24 * 30 * 6],
    ["há 2 anos", 24 * 365 * 2],
  ];
  for (const [nome, send] of origens) {
    for (const [quando, horas] of idades) {
      it(`${nome}: UTILITY com negócio ganho ${quando}, sem L2: barrado`, async () => {
        k.world.deal({ contactId: k.blocked.id, status: "WON", closedAt: k.world.hoursAgo(horas) });
        await expectBlocked(k, send);
      });
    }
    it(`${nome}: negócio ganho sem data de fechamento, aberto ou perdido: barrado`, async () => {
      k.world.deal({ contactId: k.blocked.id, status: "WON", closedAt: null });
      k.world.deal({ contactId: k.blocked.id, status: "OPEN" });
      k.world.deal({ contactId: k.blocked.id, status: "LOST" });
      await expectBlocked(k, send);
    });
  }
  it("configuração antiga com wonDealMaxAgeMonths é aceita e descartada: não vira autorização", async () => {
    harnessState.settings["contact.optOut"] = JSON.stringify({ wonDealMaxAgeMonths: 12 });
    k.world.deal({ contactId: k.blocked.id, status: "WON", closedAt: k.world.hoursAgo(24) });
    await expectBlocked(k, emissores["API externa"]);
  });
});

describe("vínculo L2 (pedido do próprio cliente em execução): UTILITY sai como OPERACIONAL", () => {
  const agenda = (id: string) => () => as("agenda", template(k, "tpl_util"), { requestRef: { kind: "agenda_scheduled", id } });

  it("agenda 'scheduled' SENDING criada depois do bloqueio, com inbound nas 24 h anteriores ao pedido: sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    k.world.agenda({ id: "ag-1", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(10) });
    await expectSent(k, agenda("ag-1"));
  });
  it("pedido criado ANTES do bloqueio: barrado", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 60 });
    k.world.agenda({ id: "ag-2", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(55) });
    await expectBlocked(k, agenda("ag-2"));
  });
  it("pedido sem inbound do cliente nas 24 h anteriores: barrado (mesmo com mensagem comum depois do bloqueio)", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    k.world.agenda({ id: "ag-3", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(10) });
    await expectBlocked(k, agenda("ag-3"));
  });
  it("pedido de régua (followup), fora de SENDING ou de outro contato: barrado", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    k.world.agenda({ id: "ag-4", contactId: k.blocked.id, conversationId: k.conv.id, kind: "followup", status: "SENDING", createdAt: k.world.hoursAgo(10) });
    k.world.agenda({ id: "ag-5", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "PENDING", createdAt: k.world.hoursAgo(10) });
    k.world.agenda({ id: "ag-6", contactId: "ct-outro", conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(10) });
    for (const id of ["ag-4", "ag-5", "ag-6"]) await expectBlocked(k, agenda(id));
  });
  it("falha de leitura do vínculo: retido (read_failed), nada sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    k.world.agenda({ id: "ag-7", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(10) });
    k.world.w.fail.add("link");
    await expectHeld(k, agenda("ag-7"), "read_failed");
    await expectHeld(k, emissores["API externa"], "read_failed");
  });
});

describe("findOperationalLink só devolve L2 ou nada", () => {
  it("tipo: o único vínculo é L2_pedido_do_cliente", () => {
    expectTypeOf<OperationalLink>().toEqualTypeOf<"L2_pedido_do_cliente">();
  });
  it("leitor: com mensagens comuns do cliente de qualquer idade e sem pedido, devolve null; com pedido válido, L2", async () => {
    k.world.w.optouts[0]!.optedOutAt = k.world.hoursAgo(24 * 10);
    for (const h of [1, 24, 24 * 3, 24 * 6]) k.world.inbound(k.conv.id, { hoursAgo: h, content: "ok" });
    const base = { organizationId: ORG, contactIds: [k.blocked.id], channelId: "ch-1", optedOutAt: k.world.w.optouts[0]!.optedOutAt, now: k.world.w.now };
    await expect(k.world.reader.findOperationalLink(base)).resolves.toBeNull();
    await expect(k.world.reader.findOperationalLink({ ...base, requestId: "inexistente" })).resolves.toBeNull();
    k.world.agenda({ id: "ag-ok", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(10) });
    await expect(k.world.reader.findOperationalLink({ ...base, requestId: "ag-ok" })).resolves.toBe("L2_pedido_do_cliente");
  });
  it("sem hora do bloqueio: nada vale", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    k.world.agenda({ id: "ag-x", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(10) });
    const out = await k.world.reader.findOperationalLink({ organizationId: ORG, contactIds: [k.blocked.id], channelId: "ch-1", optedOutAt: null, now: k.world.w.now, requestId: "ag-x" });
    expect(out).toBeNull();
  });
});
