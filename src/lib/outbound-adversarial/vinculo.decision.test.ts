/**
 * Adversarial: vínculos operacionais (modelo UTILITY com bloqueio ativo).
 *
 * B1: o vínculo "atendimento aberto" (L3) só conta mensagem do cliente
 *     ESTRITAMENTE posterior ao bloqueio. A mensagem que pediu para parar (e as
 *     anteriores a ela) não abrem a porta por 7 dias, por nenhum emissor.
 * B1b: negócio ganho (ontem, há 6 meses, há 2 anos) NÃO autoriza UTILITY: só
 *     vínculo ATUAL (L2 pedido do cliente em execução, L3 atendimento aberto).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { as, expectBlocked, expectHeld, expectSent, setupKit, teardownKit, template, type Kit } from "@/test-setup/outbound-adversarial-kit";
import { harnessState } from "@/test-setup/outbound-harness";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_util: "UTILITY" });
});
afterEach(() => teardownKit());

/** Bloqueio gravado há 48 h (kit). A mensagem que pediu para parar tem a mesma hora do bloqueio. */
const AT_BLOCK = 48;
const emissores = {
  "mensagem agendada": () => as("scheduled_message", template(k, "tpl_util")),
  "API externa": () => as("api_external", template(k, "tpl_util")),
  "automação (gatilho de etapa)": () => as("automation", template(k, "tpl_util")),
  "inatividade": () => as("inactivity", template(k, "tpl_util")),
} as const;

describe("B1: L3 só conta mensagem do cliente posterior ao bloqueio", () => {
  for (const [nome, send] of Object.entries(emissores)) {
    it(`${nome}: só a mensagem do pedido de parar (mesmo instante do bloqueio) e as anteriores: UTILITY barrado`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 70 });
      k.world.inbound(k.conv.id, { hoursAgo: AT_BLOCK });
      await expectBlocked(k, send);
    });
    it(`${nome}: mensagem do cliente DEPOIS do bloqueio (atendimento reaberto por ele): UTILITY sai`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: AT_BLOCK });
      k.world.inbound(k.conv.id, { hoursAgo: 1 });
      await expectSent(k, send);
    });
  }

  it("mensagem posterior ao bloqueio mas fora do prazo de 7 dias não vale (bloqueio antigo)", async () => {
    k.world.w.optouts[0]!.optedOutAt = k.world.hoursAgo(24 * 20);
    k.world.inbound(k.conv.id, { hoursAgo: 24 * 10 });
    await expectBlocked(k, emissores["API externa"]);
  });
  it("mensagem posterior ao bloqueio, conversa encerrada: não vale", async () => {
    k.world.conv = undefined as never;
    const closed = k.world.conversation({ contactId: k.blocked.id, status: "RESOLVED" });
    k.world.inbound(closed.id, { hoursAgo: 1 });
    k.world.w.conversations.splice(k.world.w.conversations.findIndex((c) => c.id === k.conv.id), 1);
    await expectBlocked(k, emissores["API externa"]);
  });
});

describe("B1b: negócio ganho NÃO autoriza envio operacional (decisão do dono, 11/12)", () => {
  const idades: Array<[string, number]> = [
    ["ontem", 24],
    ["há 6 meses", 24 * 30 * 6],
    ["há 2 anos", 24 * 365 * 2],
  ];
  for (const [nome, send] of Object.entries(emissores)) {
    for (const [quando, horas] of idades) {
      it(`${nome}: UTILITY com negócio ganho ${quando}, sem L2 nem L3: barrado`, async () => {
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
    it(`${nome}: negócio ganho E vínculo atual (L3, cliente escreveu depois do bloqueio): sai pelo vínculo atual, não pelo ganho`, async () => {
      k.world.deal({ contactId: k.blocked.id, status: "WON", closedAt: k.world.hoursAgo(24) });
      k.world.inbound(k.conv.id, { hoursAgo: 1 });
      await expectSent(k, send);
    });
  }
  it("configuração antiga com wonDealMaxAgeMonths é aceita e descartada: não vira autorização", async () => {
    harnessState.settings["contact.optOut"] = JSON.stringify({ wonDealMaxAgeMonths: 12 });
    k.world.deal({ contactId: k.blocked.id, status: "WON", closedAt: k.world.hoursAgo(24) });
    await expectBlocked(k, emissores["API externa"]);
  });
});

describe("vínculo L2 (pedido do próprio cliente em execução): UTILITY sai", () => {
  it("agenda 'scheduled' criada depois do bloqueio, cliente escreveu até 24 h antes do pedido: sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    k.world.agenda({ id: "ag-1", contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(10) });
    await expectSent(k, () => as("agenda", template(k, "tpl_util"), { requestRef: { kind: "agenda_scheduled", id: "ag-1" } }));
  });
});

describe("modelo não depende do vínculo para passar quando é resposta", () => {
  it("UTILITY em resposta ao cliente na janela (conversa ativa, 1 h): sai mesmo sem vínculo", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectSent(k, () => as("pessoa", template(k, "tpl_util")));
  });
});
