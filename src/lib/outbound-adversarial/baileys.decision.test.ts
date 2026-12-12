/**
 * Adversarial B2: Baileys por LID não pode passar como "sem bloqueio comprovado".
 *
 * O destino do WhatsApp QR pode ser um LID (`xxx@lid`), sem telefone. O contato dele se resolve
 * pela conversa que guarda o JID (`conversations.waJid`), da mesma organização e do mesmo canal.
 * LID sem correspondência = INDISPONIVEL (retém), nunca NENHUM. Resposta legítima a um LID
 * resolvido continua saindo. Mesma varredura nos demais tipos de JID.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { assertOutboundAllowed, decideOutbound } from "@/lib/outbound-decision";
import { describeBaileysSend } from "@/lib/outbound-points";
import { classifyJid } from "@/lib/outbound-facts";
import { isProactiveSendHeldError, withProactiveSendScope, type ProactiveOrigin } from "@/lib/proactive-send-guard";
import { ORG, setupKit, teardownKit, type Kit } from "@/test-setup/outbound-adversarial-kit";
import { inOrg } from "@/test-setup/outbound-harness";

let k: Kit;
const LID = "123456789012345@lid";
beforeEach(async () => {
  k = await setupKit();
});
afterEach(() => teardownKit());

/** O que a sessão Baileys faz na última etapa: descreve o JID real e decide. */
function send(jid: string, origin: ProactiveOrigin | "pessoa" = "pessoa", content: unknown = { text: "Olá" }, channelId = "ch-1") {
  const d = describeBaileysSend(jid, content);
  const run = () =>
    assertOutboundAllowed({ point: "baileys", destination: d.destination, content: d.content, nonContact: d.nonContact, organizationId: ORG, channelId });
  return inOrg(() => (origin === "pessoa" ? run() : withProactiveSendScope(origin, run, ORG)));
}
const outcome = (p: Promise<unknown>) => p.then(() => "sai" as const, (e: unknown) => (isProactiveSendHeldError(e) ? ("retido" as const) : (e as { reason?: string }).reason === "contact_opted_out" ? ("barrado" as const) : (() => { throw e; })()));

describe("classificação do JID", () => {
  it("telefone, LID, grupo e desconhecido", () => {
    expect(classifyJid("5511987654321@s.whatsapp.net")).toBe("phone");
    expect(classifyJid("5511987654321@c.us")).toBe("phone");
    expect(classifyJid("123@lid")).toBe("lid");
    expect(classifyJid("123@hosted.lid")).toBe("lid");
    expect(classifyJid("123-456@g.us")).toBe("group");
    expect(classifyJid("status@broadcast")).toBe("other");
    expect(classifyJid("123@newsletter")).toBe("other");
    expect(classifyJid("5511987654321")).toBe("other");
    expect(classifyJid("")).toBeNull();
  });
});

describe("B2: LID resolvido pela conversa (mesma organização e mesmo canal)", () => {
  beforeEach(() => {
    k.world.w.conversations.find((c) => c.id === k.conv.id)!.waJid = LID;
  });
  it("anexo por pessoa para o LID do contato bloqueado, sem contexto de resposta: barrado", async () => {
    expect(await outcome(send(LID, "pessoa", { image: { url: "x" }, caption: "c" }))).toBe("barrado");
  });
  it("abrir conversa por token (api_external) e por pessoa para o LID do bloqueado: barrado", async () => {
    expect(await outcome(send(LID, "api_external"))).toBe("barrado");
    expect(await outcome(send(LID, "pessoa"))).toBe("barrado");
  });
  it("automação, campanha, inatividade: barrado", async () => {
    for (const o of ["automation", "campaign", "inactivity", "scheduled_message"] as const) expect(await outcome(send(LID, o)), o).toBe("barrado");
  });
  it("resposta legítima ao LID (cliente escreveu há 1 h, conversa ativa do canal): sai", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 1 });
    expect(await outcome(send(LID, "pessoa"))).toBe("sai");
    expect(await outcome(send(LID, "agent_template"))).toBe("sai");
  });
  it("resposta fora da janela: barrada", async () => {
    k.world.inbound(k.conv.id, { hoursAgo: 30 });
    expect(await outcome(send(LID, "pessoa"))).toBe("barrado");
  });
  it("LID de contato SEM bloqueio, resolvido pela conversa: sai (ausência comprovada)", async () => {
    const livre = k.world.contact({ id: "ct-livre", phone: "+5531988887777" });
    k.world.conversation({ contactId: livre.id, waJid: "999@lid" });
    expect(await outcome(send("999@lid", "campaign"))).toBe("sai");
  });
  it("o LID também resolve em contacts.whatsappJid (quando alguém o gravar)", async () => {
    const c = k.world.contact({ id: "ct-jid", phone: "+5541977776666", jid: "777@lid" });
    k.world.block(c.id);
    expect(await outcome(send("777@lid", "campaign"))).toBe("barrado");
  });
});

describe("B2: LID que não se resolve é INDISPONIVEL (retém), nunca NENHUM", () => {
  it("LID sem nenhuma conversa correspondente: retido, para pessoa e para qualquer origem", async () => {
    for (const o of ["pessoa", "api_external", "campaign", "automation"] as const) expect(await outcome(send("555@lid", o)), o).toBe("retido");
  });
  it("conversa com o LID em OUTRO canal: não vale (retido)", async () => {
    k.world.channel({ id: "ch-2" });
    k.world.conversation({ contactId: k.blocked.id, channelId: "ch-2", waJid: LID });
    expect(await outcome(send(LID, "pessoa"))).toBe("retido");
  });
  it("conversa com o LID em OUTRA organização: não vale (retido)", async () => {
    const o2 = k.world.contact({ id: "ct-o2", phone: "+5519911112222", organizationId: "org-2" });
    k.world.conversation({ contactId: o2.id, organizationId: "org-2", waJid: LID });
    expect(await outcome(send(LID, "pessoa"))).toBe("retido");
  });
  it("sem canal conhecido pelo ponto: não há como provar o mesmo canal, retido", async () => {
    k.world.w.conversations.find((c) => c.id === k.conv.id)!.waJid = LID;
    const d = describeBaileysSend(LID, { text: "x" });
    const v = await inOrg(() => decideOutbound({ point: "baileys", destination: d.destination, content: d.content, organizationId: ORG, channelId: null }));
    expect(v).toMatchObject({ verdict: "hold" });
  });
  it("leitura falhando: retido", async () => {
    k.world.w.conversations.find((c) => c.id === k.conv.id)!.waJid = LID;
    k.world.w.fail.add("lookup");
    expect(await outcome(send(LID, "pessoa"))).toBe("retido");
  });
  it("LID não resolvido com o contactId do escopo SEM bloqueio: continua retido (o contactId não prova o LID)", async () => {
    const livre = k.world.contact({ id: "ct-livre", phone: "+5531988887777" });
    const d = describeBaileysSend("555@lid", { text: "x" });
    const v = await inOrg(() => decideOutbound({ point: "baileys", destination: { ...d.destination, contactId: livre.id }, content: d.content, organizationId: ORG, channelId: "ch-1" }));
    expect(v).toMatchObject({ verdict: "hold" });
  });
});

describe("varredura dos demais tipos de destino (identificador que o leitor não resolve = INDISPONIVEL)", () => {
  it("JID de telefone (com sufixo de dispositivo, @c.us ou só dígitos): barrado como o telefone", async () => {
    for (const jid of ["5511987654321@s.whatsapp.net", "5511987654321:12@s.whatsapp.net", "5511987654321@c.us", "5511987654321", "+5511987654321"]) {
      expect(await outcome(send(jid, "campaign")), jid).toBe("barrado");
    }
  });
  it("JID de telefone de contato livre: sai", async () => {
    k.world.contact({ id: "ct-livre", phone: "+5531988887777" });
    expect(await outcome(send("5531988887777@s.whatsapp.net", "campaign"))).toBe("sai");
  });
  it("domínio desconhecido (broadcast, newsletter) sem correspondência: retido", async () => {
    for (const jid of ["status@broadcast", "123@newsletter", "abc@bot"]) expect(await outcome(send(jid, "campaign")), jid).toBe("retido");
  });
  it("texto sem dígitos e sem domínio (não é telefone nem JID): retido", async () => {
    expect(await outcome(send("abc", "campaign"))).toBe("retido");
  });
  it("grupo não é contato: sai", async () => {
    expect(await outcome(send("120363000000000000@g.us", "campaign"))).toBe("sai");
  });
  it("reação e revogação não são comunicação nova, mesmo para LID não resolvido", async () => {
    expect(await outcome(send("555@lid", "campaign", { react: { text: "👍", key: {} } }))).toBe("sai");
    expect(await outcome(send("555@lid", "pessoa", { delete: {} }))).toBe("sai");
  });
  it("e-mail, BSUID, PSID/IGSID e visitante que não casam nenhum contato: ausência comprovada (o leitor sabe resolvê-los)", async () => {
    const { prismaFactsReader } = await import("@/lib/outbound-facts");
    expect(prismaFactsReader).toBeDefined();
    const world = k.world.reader;
    for (const d of [{ emails: ["ninguem@x.test"] }, { bsuid: "US.nada" }, { psid: "psid-nada" }, { visitorId: "vis-nada" }]) {
      expect((await world.lookupOptOuts({ organizationId: ORG, destination: d })).state, JSON.stringify(d)).toBe("NENHUM");
    }
  });
  it("destino sem NENHUM identificador utilizável: INDISPONIVEL", async () => {
    for (const d of [{}, { phones: [null, "123"] }, { jid: "" }]) {
      expect((await k.world.reader.lookupOptOuts({ organizationId: ORG, destination: d })).state, JSON.stringify(d)).toBe("INDISPONIVEL");
    }
  });
});
