/**
 * Adversarial: RESPOSTA A MENSAGEM RECEBIDA. A resposta legítima a quem acabou de
 * escrever segue permitida, seja IA, automação, pessoa, webchat ou e-mail (regra 1
 * do dono). O que não é resposta (contexto velho, de outra conversa, contato ou
 * canal) é barrado, e o cliente voltar a falar NÃO revoga o bloqueio (regra 4).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { decideOutbound } from "@/lib/outbound-decision";
import { currentProactiveSendScope, type ProactiveOrigin } from "@/lib/proactive-send-guard";
import { as, expectBlocked, expectSent, ORG, PHONE, setupKit, teardownKit, template, text, type Kit } from "@/test-setup/outbound-adversarial-kit";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_mkt: "MARKETING", tpl_util: "UTILITY" });
});
afterEach(() => teardownKit());

/** Quem responde não muda a decisão: pessoa, IA em turno, passo reativo de automação, oferta de ligação perdida. */
const repliers: Array<[string, ProactiveOrigin | "pessoa"]> = [
  ["pessoa", "pessoa"],
  ["agente de IA (agent_template)", "agent_template"],
  ["agente de IA (agent_flow)", "agent_flow"],
  ["oferta pós-ligação perdida", "missed_call_offer"],
];

describe("resposta no mesmo instante: quem responde não importa, o contexto importa", () => {
  for (const [nome, origem] of repliers) {
    it(`${nome}: cliente escreveu há 1 h, a resposta de texto sai`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 1 });
      await expectSent(k, () => as(origem, text(k)));
    });
    it(`${nome}: a MESMA resposta 25 h depois é barrada`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 25 });
      await expectBlocked(k, () => as(origem, text(k)));
    });
    it(`${nome}: modelo MARKETING nunca é resposta, mesmo na janela`, async () => {
      k.world.inbound(k.conv.id, { hoursAgo: 1 });
      await expectBlocked(k, () => as(origem, template(k, "tpl_mkt")));
    });
  }
  it("automação reativa (sem escopo) responde na janela e é barrada fora dela", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 2 });
    await expectSent(k, () => as("pessoa", text(k)));
    k.world.w.messages.length = 0;
    k.world.inbound(k.conv.id, { hoursAgo: 26 });
    await expectBlocked(k, () => as("pessoa", text(k)));
  });
  it("e-mail: resposta na mesma caixa dentro da janela sai; depois da janela, não", async () => {
    const { assertOutboundAllowed } = await import("@/lib/outbound-decision");
    const { inOrg } = await import("@/test-setup/outbound-harness");
    k.world.w.contacts.find((c) => c.id === k.blocked.id)!.email = "ana@cliente.test";
    const row = { id: "e1", organizationId: ORG, accountEmail: "caixa@org.test", contactId: k.blocked.id, folder: "INBOX" as const, receivedAt: k.world.hoursAgo(2) };
    k.world.w.emails.push(row);
    const send = () => inOrg(() => assertOutboundAllowed({ point: "email", destination: { emails: ["ana@cliente.test"] }, content: { kind: "livre" }, mailbox: "caixa@org.test" }));
    await expect(send()).resolves.toBeUndefined();
    row.receivedAt = k.world.hoursAgo(26);
    await expect(send()).rejects.toMatchObject({ reason: "contact_opted_out" });
  });
  it("webchat (ponto próprio, destino só pelo contato): resposta na janela sai; sem contexto, barrada", async () => {
    const { assertOutboundAllowed } = await import("@/lib/outbound-decision");
    const { inOrg } = await import("@/test-setup/outbound-harness");
    const send = () => inOrg(() => assertOutboundAllowed({ point: "webchat", destination: { contactId: k.blocked.id }, content: { kind: "livre" }, organizationId: ORG, channelId: "ch-1" }));
    await expect(send()).rejects.toMatchObject({ reason: "contact_opted_out" });
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expect(send()).resolves.toBeUndefined();
  });
});

describe("contexto que NÃO é resposta", () => {
  it("mensagem antiga, de outra conversa (encerrada), de outro contato ou de outro canal", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    const closed = k.world.conversation({ contactId: k.blocked.id, status: "RESOLVED" });
    k.world.inbound(closed.id, { hoursAgo: 1 });
    const other = k.world.contact({ id: "ct-o", phone: "+5521955554444" });
    k.world.inbound(k.world.conversation({ contactId: other.id }).id, { hoursAgo: 1 });
    k.world.channel({ id: "ch-2" });
    k.world.inbound(k.world.conversation({ contactId: k.blocked.id, channelId: "ch-2" }).id, { hoursAgo: 1, channelId: "ch-2" });
    await expectBlocked(k, () => as("pessoa", text(k)));
  });
  it("reinício de sessão do canal depois da mensagem do cliente invalida o contexto", async () => {
    k.world.w.channels.find((c) => c.id === "ch-1")!.sessionResetAt = k.world.hoursAgo(0.5);
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => as("pessoa", text(k)));
  });
  it("mensagem recebida em outra organização com o mesmo telefone não é contexto", async () => {
    const other = k.world.contact({ id: "ct-org2", phone: PHONE, organizationId: "org-2" });
    k.world.inbound(k.world.conversation({ contactId: other.id, organizationId: "org-2" }).id, { hoursAgo: 1, organizationId: "org-2" });
    await expectBlocked(k, () => as("pessoa", text(k)));
  });
});

describe("o cliente voltar a falar responde o pedido, mas não revoga o bloqueio", () => {
  it("resposta sai agora; uma oferta comercial depois (modelo MARKETING ou texto proativo) continua barrada", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 0.1 });
    await expectSent(k, () => as("pessoa", text(k)));
    await expectBlocked(k, () => as("campaign", template(k, "tpl_mkt")));
    await expectBlocked(k, () => as("api_external", text(k)));
    expect(k.world.w.optouts.every((o) => o.active)).toBe(true);
  });
});

describe("retomada agendada a pedido do cliente (agenda kind scheduled)", () => {
  const ask = (id: string, over: Partial<Parameters<Kit["world"]["agenda"]>[0]> = {}) =>
    k.world.agenda({ id, contactId: k.blocked.id, conversationId: k.conv.id, kind: "scheduled", status: "SENDING", createdAt: k.world.hoursAgo(10), ...over });
  const viaAgenda = (id: string, send: () => Promise<unknown>) => as("agenda", send, { requestRef: { kind: "agenda_scheduled", id } });

  it("pedido feito DEPOIS do bloqueio, com o cliente tendo escrito antes dele e a janela aberta: o texto sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 12 });
    ask("ag-1");
    await expectSent(k, () => viaAgenda("ag-1", text(k)));
  });
  it("fora da janela: texto barrado; modelo UTILITY (pedido do cliente = vínculo) sai; MARKETING, barrado", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    ask("ag-1");
    await expectBlocked(k, () => viaAgenda("ag-1", text(k)));
    await expectSent(k, () => viaAgenda("ag-1", template(k, "tpl_util")));
    await expectBlocked(k, () => viaAgenda("ag-1", template(k, "tpl_mkt")));
  });
  it("pedido criado ANTES do bloqueio: não vale, barrado", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 60 });
    ask("ag-1", { createdAt: k.world.hoursAgo(50) });
    await expectBlocked(k, () => viaAgenda("ag-1", text(k)));
  });
  it("referência forjada: id inexistente, de outro contato, régua (followup) ou não em execução: barrado", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 12 });
    const other = k.world.contact({ id: "ct-o", phone: "+5521955554444" });
    const oc = k.world.conversation({ contactId: other.id });
    k.world.agenda({ id: "ag-outro", contactId: other.id, conversationId: oc.id });
    ask("ag-regua", { kind: "followup" });
    ask("ag-pendente", { status: "PENDING" });
    for (const id of ["nao-existe", "ag-outro", "ag-regua", "ag-pendente"]) {
      await expectBlocked(k, () => viaAgenda(id, text(k)));
    }
  });
  it("sem a referência (régua de acompanhamento): proativa, barrada", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 12 });
    ask("ag-1");
    await expectBlocked(k, () => as("agenda", text(k)));
  });
  it("falha ao verificar o pedido: retém, não presume", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 12 });
    ask("ag-1");
    k.world.w.fail.add("link");
    const v = await as("agenda", () => decideOutbound({ point: "meta", destination: { phones: [PHONE] }, content: { kind: "livre" }, organizationId: ORG, channelId: "ch-1", scope: currentProactiveSendScope() }), { requestRef: { kind: "agenda_scheduled", id: "ag-1" } });
    expect(v).toMatchObject({ verdict: "hold" });
  });
});

describe("oferta pós-ligação perdida", () => {
  it("MARKETING: barrado; UTILITY com ligação recebida na janela (contexto de resposta): sem vínculo, ainda barrado; com vínculo, sai", async () => {
    k.world.w.calls.push({ id: "c1", organizationId: ORG, contactId: k.blocked.id, conversationId: k.conv.id, direction: "USER_INITIATED", eventKind: "connect", createdAt: k.world.hoursAgo(1) });
    await expectBlocked(k, () => as("missed_call_offer", template(k, "tpl_mkt")));
    await expectSent(k, () => as("missed_call_offer", template(k, "tpl_util")));
  });
});
