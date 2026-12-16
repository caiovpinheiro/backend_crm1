/**
 * Adversarial B1c (decisão do dono, 11/12): a API tem o MESMO tratamento de pessoa e IA quando
 * responde legitimamente ao cliente que escreveu, na mesma empresa, contato e conversa, dentro da
 * janela. A classificação olha finalidade, origem e contexto, nunca só o emissor: campanha,
 * automação proativa, inatividade, agenda de reativação e mensagem agendada não se apresentam
 * como resposta, nem chamando a API por dentro nem abrindo escopo `api_external`. Na dúvida ou
 * falha de validação, não envia.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { withProactiveSendScope } from "@/lib/proactive-send-guard";
import {
  as, asApiReply, expectBlocked, expectHeld, expectSent, nested, ORG, PHONE, setupKit, teardownKit, template, text, type Kit,
} from "@/test-setup/outbound-adversarial-kit";
import { inOrg } from "@/test-setup/outbound-harness";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_mkt: "MARKETING", tpl_util: "UTILITY", tpl_auth: "AUTHENTICATION" });
});
afterEach(() => teardownKit());

describe("API individual dentro do contexto: igual a pessoa e IA", () => {
  it("texto: cliente escreveu há 1 h na conversa declarada: pessoa, IA e API saem", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectSent(k, () => as("pessoa", text(k)));
    await expectSent(k, () => as("agent_template", text(k)));
    await expectSent(k, () => asApiReply(k.conv.id, text(k)));
  });
  it("a MESMA resposta 25 h depois é barrada para os três", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 25 });
    await expectBlocked(k, () => as("pessoa", text(k)));
    await expectBlocked(k, () => as("agent_template", text(k)));
    await expectBlocked(k, () => asApiReply(k.conv.id, text(k)));
  });
  it("modelo UTILITY em resposta: sai; MARKETING e categoria desconhecida: barrados, mesmo na janela", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectSent(k, () => asApiReply(k.conv.id, template(k, "tpl_util")));
    await expectBlocked(k, () => asApiReply(k.conv.id, template(k, "tpl_mkt")));
    await expectBlocked(k, () => asApiReply(k.conv.id, template(k, "tpl_nao_existe")));
    await expectBlocked(k, () => asApiReply(k.conv.id, template(k, "tpl_auth")));
  });
  it("resposta por API não revoga o bloqueio: uma oferta depois (API sem declarar resposta) continua barrada", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 0.1 });
    await expectSent(k, () => asApiReply(k.conv.id, text(k)));
    await expectBlocked(k, () => as("api_external", text(k)));
    expect(k.world.w.optouts.every((o) => o.active)).toBe(true);
  });
});

describe("API que não é resposta individual declarada: proativa", () => {
  it("rota que não declara resposta (abre conversa, cria nota, dispara automação, lote): barrada mesmo com o cliente na janela", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => as("api_external", text(k)));
    await expectBlocked(k, () => as("api_external", template(k, "tpl_mkt")));
  });
  it("UTILITY por API sem declarar resposta só sai pelo vínculo L2, nunca por parecer resposta (mensagem comum do cliente não libera)", async () => {
    await expectBlocked(k, () => as("api_external", template(k, "tpl_util")));
    k.world.inbound(k.conv.id, { hoursAgo: 1, content: "ok" });
    await expectBlocked(k, () => as("api_external", template(k, "tpl_util")));
  });
  it("lote por API (vários destinos no mesmo pedido, sem declarar resposta): barrado para o bloqueado, livre sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    k.world.contact({ id: "ct-livre", phone: "+5531988887777" });
    await inOrg(() =>
      withProactiveSendScope("api_external", async () => {
        await expectBlocked(k, text(k));
        await expectSent(k, text(k, "+5531988887777"));
      }, ORG),
    );
  });
  it("a declaração vale para UMA conversa: o mesmo pedido enviando a outro contato bloqueado é barrado", async () => {
    const other = k.world.contact({ id: "ct-b2", phone: "+5521955554444" });
    k.world.block(other.id);
    const otherConv = k.world.conversation({ contactId: other.id });
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    k.world.inbound(otherConv.id, { hoursAgo: 1 });
    await inOrg(() =>
      asApiReply(k.conv.id, async () => {
        await expectSent(k, text(k));
        await expectBlocked(k, text(k, "+5521955554444"));
      }),
    );
  });
  it("a declaração fora de um escopo api_external não faz nada (pessoa continua pessoa, outra origem continua a dela)", async () => {
    const { declareApiIndividualReply } = await import("@/lib/proactive-send-guard");
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => as("campaign", async () => { declareApiIndividualReply(k.conv.id); return text(k)(); }));
    await expectBlocked(k, () => as("inactivity", async () => { declareApiIndividualReply(k.conv.id); return text(k)(); }));
  });
});

describe("contexto da API que NÃO vale (na dúvida, não envia)", () => {
  it("fora da janela de 24 h", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    await expectBlocked(k, () => asApiReply(k.conv.id, text(k)));
  });
  it("outra conversa: a declarada não tem mensagem do cliente; a do cliente está em outra conversa ativa", async () => {
    const vazia = k.world.conversation({ contactId: k.blocked.id });
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => asApiReply(vazia.id, text(k)));
  });
  it("conversa declarada encerrada: barrado", async () => {
    const closed = k.world.conversation({ contactId: k.blocked.id, status: "RESOLVED" });
    k.world.inbound(closed.id, { hoursAgo: 1 });
    await expectBlocked(k, () => asApiReply(closed.id, text(k)));
  });
  it("outro canal: a conversa declarada é de outro canal que o do envio", async () => {
    k.world.channel({ id: "ch-2" });
    const c2 = k.world.conversation({ contactId: k.blocked.id, channelId: "ch-2" });
    k.world.inbound(c2.id, { hoursAgo: 1, channelId: "ch-2" });
    await expectBlocked(k, () => asApiReply(c2.id, text(k)));
  });
  it("outro contato com o mesmo telefone: a conversa declarada é do duplicado, não do contato bloqueado", async () => {
    const dup = k.world.contact({ id: "ct-dup", phone: "5511987654321" });
    const dupConv = k.world.conversation({ contactId: dup.id });
    k.world.inbound(dupConv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => asApiReply(dupConv.id, text(k)));
  });
  it("conversa inexistente ou de outra organização: barrado", async () => {
    const org2 = k.world.contact({ id: "ct-o2", phone: PHONE, organizationId: "org-2" });
    const c2 = k.world.conversation({ contactId: org2.id, organizationId: "org-2" });
    k.world.inbound(c2.id, { hoursAgo: 1, organizationId: "org-2" });
    await expectBlocked(k, () => asApiReply("nao-existe", text(k)));
    await expectBlocked(k, () => asApiReply(c2.id, text(k)));
  });
  it("reinício de sessão do canal depois da mensagem do cliente: barrado", async () => {
    k.world.w.channels.find((c) => c.id === "ch-1")!.sessionResetAt = k.world.hoursAgo(0.5);
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => asApiReply(k.conv.id, text(k)));
  });
});

describe("falha de validação: retém, nunca presume resposta", () => {
  it("leitura do contexto falhando: retido", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    k.world.w.fail.add("context");
    await expectHeld(k, () => asApiReply(k.conv.id, text(k)), "read_failed");
  });
  it("leitura do bloqueio falhando: retido", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    k.world.w.fail.add("lookup");
    await expectHeld(k, () => asApiReply(k.conv.id, text(k)), "read_failed");
  });
  it("contato não resolvido (leitura dos contatos falha): retido", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    k.world.w.fail.add("resolve");
    await expectHeld(k, () => asApiReply(k.conv.id, text(k)), "read_failed");
  });
});

describe("campanha, automação proativa, inatividade, agenda e mensagem agendada NÃO se apresentam como resposta pela API", () => {
  const outers: Array<[string, Parameters<typeof nested>[0][number]]> = [
    ["campanha", ["campaign"]],
    ["automação disparada por campanha", ["automation", { massa: true }]],
    ["automação proativa (etapa, etiqueta, tempo)", ["automation"]],
    ["inatividade", ["inactivity"]],
    ["agenda de reativação (régua, sem pedido do cliente)", ["agenda"]],
    ["mensagem agendada", ["scheduled_message"]],
    ["pesquisa de satisfação", ["csat"]],
  ];
  for (const [nome, outer] of outers) {
    it(`${nome} chamando a API por dentro (rota declara resposta): barrado`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 1 });
      const { declareApiIndividualReply } = await import("@/lib/proactive-send-guard");
      await expectBlocked(k, () =>
        nested([outer, ["api_external"]], async () => {
          declareApiIndividualReply(k.conv.id);
          return text(k)();
        }),
      );
    });
    it(`${nome} abrindo escopo api_external já com a resposta declarada: barrado`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 1 });
      await expectBlocked(k, () => nested([outer, ["api_external", { apiReply: { conversationId: k.conv.id } }]], text(k)));
      await expectBlocked(k, () => nested([outer, ["api_external", { apiReply: { conversationId: k.conv.id } }]], template(k, "tpl_mkt")));
    });
    it(`API (resposta declarada) com ${nome} aberta por dentro: barrado`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 1 });
      const { declareApiIndividualReply } = await import("@/lib/proactive-send-guard");
      await expectBlocked(k, () =>
        inOrg(() =>
          withProactiveSendScope("api_external", async () => {
            declareApiIndividualReply(k.conv.id);
            return nested([outer], text(k));
          }, ORG),
        ),
      );
    });
  }
  it("controle: a mesma API, sem nenhum escopo proativo por fora, com a mesma conversa, sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectSent(k, () => asApiReply(k.conv.id, text(k)));
  });
});
