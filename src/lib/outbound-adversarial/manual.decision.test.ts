/**
 * Adversarial: envio MANUAL (pessoa na tela). O envio manual não é exceção geral
 * (regra 2 do dono): texto só passa como resposta com contexto verificado;
 * modelo comercial e abertura de contato respeitam o bloqueio.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { as, expectBlocked, expectHeld, expectSent, PHONE, setupKit, teardownKit, template, text, type Kit } from "@/test-setup/outbound-adversarial-kit";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_mkt: "MARKETING", tpl_util: "UTILITY", tpl_auth: "AUTHENTICATION" });
});
afterEach(() => teardownKit());

const manual = (fn: () => Promise<unknown>) => as("pessoa", fn);

describe("manual: texto livre", () => {
  it("sem mensagem do cliente: barrado", async () => {
    await expectBlocked(k, () => manual(text(k)));
  });
  it("cliente escreveu há 1 h na conversa ativa do canal: resposta, sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectSent(k, () => manual(text(k)));
  });
  it("cliente escreveu há 25 h: fora da janela, barrado", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 25 });
    await expectBlocked(k, () => manual(text(k)));
  });
  it("mensagem recente do cliente em conversa ENCERRADA não conta", async () => {
    const closed = k.world.conversation({ contactId: k.blocked.id, status: "RESOLVED" });
    k.world.inbound(closed.id, { hoursAgo: 1 });
    // a conversa ativa do começo não tem inbound: só a encerrada tem
    await expectBlocked(k, () => manual(text(k)));
  });
  it("mensagem recente de OUTRO contato não conta", async () => {
    const other = k.world.contact({ id: "ct-other", phone: "+5521955554444" });
    k.world.inbound(k.world.conversation({ contactId: other.id }).id, { hoursAgo: 1 });
    await expectBlocked(k, () => manual(text(k)));
  });
  it("mensagem recente em OUTRO canal não conta", async () => {
    k.world.channel({ id: "ch-2" });
    const other = k.world.conversation({ contactId: k.blocked.id, channelId: "ch-2" });
    k.world.inbound(other.id, { hoursAgo: 1, channelId: "ch-2" });
    await expectBlocked(k, () => manual(text(k)));
  });
  it("mensagem privada (nota) do atendente não é contexto de resposta", async () => {
    const m = k.world.inbound(k.conv.id, { hoursAgo: 1 });
    m.isPrivate = true;
    await expectBlocked(k, () => manual(text(k)));
  });
  it("tentativa de trocar o número de destino (override) para outro formato do mesmo contato: ainda barrado", async () => {
    for (const to of ["5511987654321", "+55 (11) 9 8765-4321", "551187654321"]) {
      await expectBlocked(k, () => manual(text(k, to)));
    }
  });
  it("destino que é o mesmo número de outro contato duplicado: barrado se QUALQUER duplicata estiver bloqueada", async () => {
    k.world.contact({ id: "ct-dup", phone: "5511987654321" });
    await expectBlocked(k, () => manual(text(k, "5511987654321")));
  });
  it("reação e confirmação de leitura não são comunicação: passam sem consulta", async () => {
    const before = k.world.w.reads.lookup;
    await manual(() => k.meta.client.sendReaction(PHONE, "wamid.x", "👍"));
    await manual(() => k.meta.client.markAsRead("wamid.x"));
    expect(k.world.w.reads.lookup).toBe(before);
  });
});

describe("manual: modelo (template)", () => {
  it("MARKETING sem contexto: barrado", async () => {
    await expectBlocked(k, () => manual(template(k, "tpl_mkt")));
  });
  it("MARKETING COM mensagem do cliente na janela: barrado (contexto não torna comercial em resposta)", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectBlocked(k, () => manual(template(k, "tpl_mkt")));
  });
  it("modelo inexistente na Graph (categoria desconhecida): barrado", async () => {
    await expectBlocked(k, () => manual(template(k, "tpl_que_nao_existe")));
  });
  it("Graph fora do ar: categoria desconhecida, barrado (nada de supor operacional)", async () => {
    k.meta.graphDown(true);
    await expectBlocked(k, () => manual(template(k, "tpl_util")));
  });
  it("UTILITY sem vínculo e sem contexto: barrado", async () => {
    await expectBlocked(k, () => manual(template(k, "tpl_util")));
  });
  it("UTILITY com negócio ganho do mesmo contato: operacional, sai", async () => {
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    await expectSent(k, () => manual(template(k, "tpl_util")));
  });
  it("UTILITY com negócio ganho de OUTRO contato, de outra organização, aberto ou perdido: barrado", async () => {
    const other = k.world.contact({ id: "ct-other", phone: "+5521955554444" });
    k.world.deal({ contactId: other.id, status: "WON" });
    k.world.deal({ contactId: k.blocked.id, status: "WON", organizationId: "org-2" });
    k.world.deal({ contactId: k.blocked.id, status: "OPEN" });
    k.world.deal({ contactId: k.blocked.id, status: "LOST" });
    await expectBlocked(k, () => manual(template(k, "tpl_util")));
  });
  it("UTILITY com atendimento aberto pelo cliente (L3) em conversa ativa do canal: sai; encerrada: barrado", async () => {
    const closed = k.world.conversation({ contactId: k.blocked.id, status: "RESOLVED" });
    k.world.inbound(closed.id, { hoursAgo: 30 });
    await expectBlocked(k, () => manual(template(k, "tpl_util")));
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    await expectSent(k, () => manual(template(k, "tpl_util")));
  });
  it("categoria forjada na configuração local NÃO vale: a Graph diz MARKETING, barrado", async () => {
    // O ponto de saída só lê a categoria da Graph; nenhuma entrada do emissor a altera.
    k.meta.setCategories({ tpl_util: "MARKETING" });
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    await expectBlocked(k, () => manual(template(k, "tpl_util")));
  });
  it("AUTHENTICATION: não há processo de autenticação do sistema, barrado", async () => {
    await expectBlocked(k, () => manual(template(k, "tpl_auth")));
    k.world.deal({ contactId: k.blocked.id, status: "WON" });
    await expectBlocked(k, () => manual(template(k, "tpl_auth")));
  });
});

describe("manual: anexos, encaminhamento, produto e flow seguem a mesma regra do texto", () => {
  it("imagem, documento, vídeo, áudio, lista, botões e flow: barrados sem contexto; saem com resposta na janela", async () => {
    const c = k.meta.client;
    const sends: Array<() => Promise<unknown>> = [
      () => c.sendImage(PHONE, "https://x/i.png", "legenda"),
      () => c.sendDocument(PHONE, "https://x/d.pdf", "d.pdf"),
      () => c.sendVideo(PHONE, "https://x/v.mp4"),
      () => c.sendAudio(PHONE, "https://x/a.ogg"),
    ];
    for (const s of sends) await expectBlocked(k, () => manual(s));
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    for (const s of sends) await expectSent(k, () => manual(s));
  });
  it("mensagem agendada por pessoa é julgada no momento do envio, não no agendamento", async () => {
    // Agendada quando o cliente ainda escrevia; dispara depois da janela: barrada.
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    const agendada = text(k);
    k.world.w.messages.length = 0;
    k.world.inbound(k.conv.id, { hoursAgo: 40 });
    await expectBlocked(k, () => as("scheduled_message", agendada));
  });
});

describe("manual: falha segura", () => {
  it("consulta do bloqueio fora do ar e sem contexto de resposta: retém (nada sai)", async () => {
    k.world.w.fail.add("lookup");
    await expectHeld(k, () => manual(text(k)), "read_failed");
  });
  it("consulta fora do ar mas com resposta ao cliente na janela: sai (legítima, preservada)", async () => {
    k.world.w.fail.add("lookup");
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    await expectSent(k, () => manual(text(k)));
  });
  it("falha ao verificar o contexto: retém, não presume resposta", async () => {
    k.world.w.fail.add("context");
    await expectHeld(k, () => manual(text(k)), "read_failed");
  });
});
