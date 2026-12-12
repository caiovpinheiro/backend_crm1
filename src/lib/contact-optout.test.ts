/**
 * Pedido para não receber proativas gravado no contato: gravação, reversão,
 * corrida entre réplicas, isolamento por organização, volta explícita do
 * cliente e captura pela IA. Banco em memória; textos sintéticos.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ fake: null as null | ReturnType<typeof import("@/test-setup/contact-optout-fake").createOptOutFake>, config: null as string | null, messageTimes: [] as Date[], audit: [] as unknown[] }));

vi.mock("@/lib/prisma-base", async () => {
  const { createOptOutFake } = await import("@/test-setup/contact-optout-fake");
  h.fake = createOptOutFake();
  return {
    prismaBase: {
      contactProactiveOptOut: h.fake.model,
      message: { findMany: vi.fn(async () => h.messageTimes.map((createdAt) => ({ createdAt }))) },
      organizationSetting: { findFirst: vi.fn(async () => (h.config === null ? null : { value: h.config })) },
    },
  };
});
vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async (a: unknown) => void h.audit.push(a)) }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import {
  __resetContactOptOutConfigCache,
  isOptIn,
  noteInboundForOptOut,
  parseContactOptOutConfig,
  readContactOptOut,
  recordContactOptOut,
  revokeContactOptOut,
} from "@/lib/contact-optout";
import { captureOptOutFromTurn } from "@/services/ai-v2/optout-capture";

const T0 = new Date("2026-12-11T10:00:00Z");
const T1 = new Date("2026-12-11T11:00:00Z");
const T2 = new Date("2026-12-11T12:00:00Z");
/** Contexto que o gancho entrega ao detector de pedido de parar (conversa e hora da mensagem). */
const STOP = { organizationId: "org-1", conversationId: "cv-1", firstMessageAt: T1 };

beforeEach(() => {
  h.fake!.rows.length = 0;
  h.fake!.state.failReads = false;
  h.config = null;
  h.audit.length = 0;
  h.messageTimes = [];
  __resetContactOptOutConfigCache();
});

describe("registro por contato e organização", () => {
  it("sem registro: contato livre (comportamento de antes)", async () => {
    expect(await readContactOptOut("org-1", "ct-1")).toMatchObject({ optedOut: false });
  });

  it("grava com origem, canal e data; duas gravações simultâneas geram 1 linha", async () => {
    const [a, b] = await Promise.all([
      recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "ai", channel: "whatsapp", eventAt: T0, conversationId: "cv-1", aiAgentId: "ag-1" }),
      recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "ai", channel: "whatsapp", eventAt: T0 }),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(h.fake!.rows).toHaveLength(1);
    expect(await readContactOptOut("org-1", "ct-1")).toMatchObject({ optedOut: true, source: "ai", channel: "whatsapp", optedOutAt: T0 });
  });

  it("outra organização com o mesmo contato/telefone não é afetada", async () => {
    await recordContactOptOut({ organizationId: "org-ead", contactId: "ct-1", source: "human", eventAt: T0 });
    expect((await readContactOptOut("org-dna", "ct-1")).optedOut).toBe(false);
    expect((await readContactOptOut("org-dna", "ct-9")).optedOut).toBe(false);
  });

  it("auditoria: gravação e reversão deixam trilha só com códigos e datas", async () => {
    await recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "human", actorUserId: "u-1", eventAt: T0 });
    await revokeContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "human", actorUserId: "u-2", eventAt: T1 });
    expect(h.audit).toMatchObject([
      { entity: "contact_optout", action: "optout_record", entityId: "ct-1", organizationId: "org-1" },
      { entity: "contact_optout", action: "optout_revoke", entityId: "ct-1", organizationId: "org-1" },
    ]);
    expect(JSON.stringify(h.audit)).not.toMatch(/content|texto|message/i);
  });

  it("falha de leitura lança (quem chama retém o envio)", async () => {
    h.fake!.state.failReads = true;
    await expect(readContactOptOut("org-1", "ct-1")).rejects.toThrow();
  });
});

describe("reversão e corrida entre réplicas", () => {
  it("pessoa autorizada reverte; o contato volta a ser livre e a linha fica para a trilha", async () => {
    await recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "ai", eventAt: T0 });
    expect(await revokeContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "human", actorUserId: "u-1", eventAt: T1 })).toBe(true);
    expect((await readContactOptOut("org-1", "ct-1")).optedOut).toBe(false);
    expect(h.fake!.rows[0]).toMatchObject({ active: false, revokedSource: "human", revokedByUserId: "u-1" });
  });

  it("gravação atrasada da IA (data antiga) não desfaz reversão mais nova por pessoa, em qualquer ordem", async () => {
    await recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "human", eventAt: T0 });
    await Promise.all([
      recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "ai", eventAt: T1 }),
      revokeContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "human", eventAt: T2 }),
    ]);
    expect((await readContactOptOut("org-1", "ct-1")).optedOut).toBe(false);
    // Reversão primeiro, gravação atrasada depois.
    await recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "ai", eventAt: T1 });
    expect((await readContactOptOut("org-1", "ct-1")).optedOut).toBe(false);
  });

  it("pedido novo do cliente depois da reversão volta a bloquear", async () => {
    await recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "ai", eventAt: T0 });
    await revokeContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "human", eventAt: T1 });
    await recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "ai", eventAt: T2 });
    expect(await readContactOptOut("org-1", "ct-1")).toMatchObject({ optedOut: true, source: "ai", optedOutAt: T2 });
    expect(h.fake!.rows[0]).toMatchObject({ revokedAt: null, revokedSource: null });
  });

  it("reversão com data anterior ou igual ao pedido não vale (empate: vence o bloqueio)", async () => {
    await recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "human", eventAt: T1 });
    expect(await revokeContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "client", eventAt: T0 })).toBe(false);
    expect(await revokeContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "client", eventAt: T1 })).toBe(false);
    expect((await readContactOptOut("org-1", "ct-1")).optedOut).toBe(true);
  });
});

describe("volta do cliente (mensagem recebida)", () => {
  const blocked = () => recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "ai", eventAt: T0 });

  it("frase explícita de volta revoga com origem client", async () => {
    await blocked();
    expect(await noteInboundForOptOut({ organizationId: "org-1", contactId: "ct-1", text: "Oi, quero voltar a receber as mensagens", at: T1 })).toBe(true);
    expect((await readContactOptOut("org-1", "ct-1")).optedOut).toBe(false);
    expect(h.fake!.rows[0]).toMatchObject({ revokedSource: "client" });
  });

  it("falar de outro assunto NÃO revoga (o cliente é atendido, o proativo continua barrado)", async () => {
    await blocked();
    expect(await noteInboundForOptOut({ organizationId: "org-1", contactId: "ct-1", text: "Qual o valor do curso?", at: T1 })).toBe(false);
    expect((await readContactOptOut("org-1", "ct-1")).optedOut).toBe(true);
  });

  it("conversa nova só revoga com reactivation=new_request e fora de cortesia", async () => {
    await blocked();
    expect(await noteInboundForOptOut({ organizationId: "org-1", contactId: "ct-1", text: "Qual o valor do curso?", at: T1, opensNewConversation: true })).toBe(false);
    h.config = JSON.stringify({ reactivation: "new_request" });
    __resetContactOptOutConfigCache();
    expect(await noteInboundForOptOut({ organizationId: "org-1", contactId: "ct-1", text: "ok obrigado", at: T1, opensNewConversation: true })).toBe(false);
    expect(await noteInboundForOptOut({ organizationId: "org-1", contactId: "ct-1", text: "Qual o valor do curso?", at: T1, opensNewConversation: true })).toBe(true);
  });

  it("frases próprias da organização (optInTerms)", async () => {
    expect(await isOptIn("pode retomar o contato", ["pode retomar o contato"], STOP)).toBe(true);
    expect(await isOptIn("pode retomar o contato", undefined, STOP)).toBe(false);
  });

  it("frase de recusa NÃO é volta: negação, pedido de parar e termos largos", async () => {
    for (const t of [
      "não quero voltar a receber",
      "nao pode mandar mensagem",
      "não aceito receber isso",
      "não pode me mandar mensagem, pare de mandar",
      "nunca mais quero voltar a receber mensagens",
      "pode mandar mensagem pro meu marido",
      "aceito receber o boleto por email",
      "quero voltar a receber, mas não quero mais ligações",
    ]) expect(await isOptIn(t, undefined, STOP), t).toBe(false);
    for (const t of ["quero voltar a receber mensagens", "Pode voltar a mandar, obrigado", "Pode voltar a me mandar"]) {
      expect(await isOptIn(t, undefined, STOP), t).toBe(true);
    }
  });

  it("recusa com negação também não vale para frase própria da organização", async () => {
    expect(await isOptIn("não pode retomar o contato", ["pode retomar o contato"], STOP)).toBe(false);
  });

  it("sem registro e sem frase de volta, nem toca o banco", async () => {
    const before = h.fake!.state.reads;
    expect(await noteInboundForOptOut({ organizationId: "org-1", contactId: "ct-1", text: "bom dia", at: T1 })).toBe(false);
    expect(h.fake!.state.reads).toBe(before);
  });
});

describe("configuração da organização", () => {
  it("ausente, ilegível ou inválida = padrões (IA não grava sozinha)", () => {
    for (const raw of [null, "", "{", '{"enforce":"sim"}', '{"campo":1}']) {
      expect(parseContactOptOutConfig(raw)).toMatchObject({ captureFromAi: false, reactivation: "explicit", humanTemplate: "warn" });
    }
  });
  it("N5: não existe chave `enforce`: valor antigo gravado é ignorado e não muda o resto", () => {
    const cfg = parseContactOptOutConfig('{"enforce":false,"captureFromAi":true}');
    expect(cfg.captureFromAi).toBe(true);
    expect("enforce" in cfg).toBe(false);
  });
});

describe("captura pela IA no encerramento do turno", () => {
  const turn = (text: string) => captureOptOutFromTurn({ organizationId: "org-1", contactId: "ct-1", conversationId: "cv-1", agentConfigId: "ag-1", channel: "meta", text, optOutTerms: undefined });

  it("hora do pedido = hora da mensagem do cliente: gravação atrasada não desfaz reversão mais nova", async () => {
    h.config = JSON.stringify({ captureFromAi: true });
    await recordContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "human", eventAt: T0 });
    await revokeContactOptOut({ organizationId: "org-1", contactId: "ct-1", source: "client", eventAt: T2 });
    h.messageTimes = [T1];
    expect(await captureOptOutFromTurn({ organizationId: "org-1", contactId: "ct-1", conversationId: "cv-1", agentConfigId: "ag-1", channel: "meta", text: "para de mandar mensagem", optOutTerms: undefined, messageIds: ["m-1"] })).toBe(false);
    expect(await readContactOptOut("org-1", "ct-1")).toMatchObject({ optedOut: false });
    // sem mensagens, cai no claim do turno (também anterior à reversão)
    h.messageTimes = [];
    expect(await captureOptOutFromTurn({ organizationId: "org-1", contactId: "ct-1", conversationId: "cv-1", agentConfigId: "ag-1", channel: "meta", text: "para de mandar mensagem", optOutTerms: undefined, messageIds: ["m-1"], claimedAt: T1 })).toBe(false);
    // pedido mais novo que a reversão reativa
    h.messageTimes = [new Date("2026-12-11T13:00:00Z")];
    expect(await captureOptOutFromTurn({ organizationId: "org-1", contactId: "ct-1", conversationId: "cv-1", agentConfigId: "ag-1", channel: "meta", text: "para de mandar mensagem", optOutTerms: undefined, messageIds: ["m-1"] })).toBe(true);
  });

  it("padrão (captureFromAi desligado): não grava nada", async () => {
    expect(await turn("para de mandar mensagem")).toBe(false);
    expect(h.fake!.rows).toHaveLength(0);
  });

  it("ligado: pedido para parar grava 1 linha source=ai com canal e conversa, sem texto", async () => {
    h.config = JSON.stringify({ captureFromAi: true });
    expect(await turn("para de mandar mensagem")).toBe(true);
    expect(h.fake!.rows).toHaveLength(1);
    expect(h.fake!.rows[0]).toMatchObject({ source: "ai", channel: "whatsapp", originConversationId: "cv-1", aiAgentId: "ag-1" });
    expect(JSON.stringify(h.fake!.rows)).not.toMatch(/mensagem/);
  });

  it("ligado, mas texto normal: não grava", async () => {
    h.config = JSON.stringify({ captureFromAi: true });
    expect(await turn("qual o valor do curso?")).toBe(false);
    expect(h.fake!.rows).toHaveLength(0);
  });
});
