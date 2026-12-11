import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  convFindUnique: vi.fn(),
  convFindFirst: vi.fn(),
  orgId: { value: "org-a" as string | null },
  settings: {} as Record<string, string | null>,
  settingReads: vi.fn(),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { conversationCsat: { findFirst: m.findFirst, updateMany: m.updateMany }, conversation: { findFirst: vi.fn(), findUnique: vi.fn() } },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { findFirst: m.convFindFirst, findUnique: m.convFindUnique } } }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => m.orgId.value }));
vi.mock("@/lib/org-settings", () => ({
  getOrgSetting: async (key: string) => {
    m.settingReads(key);
    return m.settings[key] ?? null;
  },
  getOrgSettingFor: async () => null,
  getOrgSettingOrDefault: async (_k: string, fallback: string) => fallback,
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));

import { captureCsatReply, mayBeCsatReply } from "./answer";
import { resolvePostCloseInbound } from "../post-close-return";

const NOW = new Date("2026-12-11T12:00:00Z");
const ON = JSON.stringify({ enabled: true });
const base = { contactId: "contact-1", channelId: "ch-1", now: NOW };

beforeEach(() => {
  vi.clearAllMocks();
  m.orgId.value = "org-a";
  for (const k of Object.keys(m.settings)) delete m.settings[k];
  m.findFirst.mockResolvedValue({ id: "csat-1", conversationId: "conv-old" });
  m.updateMany.mockResolvedValue({ count: 1 });
  m.convFindFirst.mockResolvedValue(null);
  m.convFindUnique.mockResolvedValue({ id: "conv-old", organizationId: "org-a", channelId: "ch-1", closedAt: NOW, hasHumanReply: true });
});

describe("pré-filtro puro", () => {
  it("só nota ou opt-out padrão justificam ler a configuração", () => {
    expect(mayBeCsatReply("4")).toBe(true);
    expect(mayBeCsatReply("pare de mandar")).toBe(true);
    for (const t of ["obrigado", "oi", "Qual o prazo?", "7", null, undefined]) expect(mayBeCsatReply(t as string | null | undefined)).toBe(false);
  });
});

describe("resposta da pesquisa", () => {
  it("desligada (chave ausente): nenhuma consulta na tabela nova e nada é gravado", async () => {
    const out = await captureCsatReply({ ...base, organizationId: "org-a", text: "4", readConfig: async () => null });
    expect(out).toBeNull();
    expect(m.findFirst).not.toHaveBeenCalled();
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it("texto que não é nota nem opt-out: nem a configuração é lida", async () => {
    const read = vi.fn(async () => ON);
    expect(await captureCsatReply({ ...base, organizationId: "org-a", text: "Qual o prazo?", readConfig: read })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(m.findFirst).not.toHaveBeenCalled();
  });

  for (const n of [1, 2, 3, 4, 5]) {
    it(`nota ${n} é gravada com score e horário, só no pedido enviado do contato dentro de 24 h`, async () => {
      const out = await captureCsatReply({ ...base, organizationId: "org-a", text: ` ${n} `, readConfig: async () => ON });
      expect(out).toEqual({ kind: "answered", conversationId: "conv-old", score: n });
      const where = m.findFirst.mock.calls[0][0].where;
      expect(where).toMatchObject({ organizationId: "org-a", contactId: "contact-1", status: "sent", channelId: "ch-1" });
      expect(where.sentAt.gte.getTime()).toBe(NOW.getTime() - 24 * 3_600_000);
      expect(m.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "csat-1", organizationId: "org-a", status: "sent" },
        data: { status: "answered", score: n, answeredAt: NOW },
      });
      // Nenhum texto livre vai para o banco.
      expect(Object.keys(m.updateMany.mock.calls[0][0].data).sort()).toEqual(["answeredAt", "score", "status"]);
    });
  }

  it("fora da escala (0, 6, 10) ou texto: não é resposta, segue o caminho normal e nada é gravado", async () => {
    for (const t of ["0", "6", "10", "4 estrelas"]) {
      expect(await captureCsatReply({ ...base, organizationId: "org-a", text: t, readConfig: async () => ON })).toBeNull();
    }
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it("sem pedido aberto e sem resposta recente (vencido, outro contato): caminho normal", async () => {
    m.findFirst.mockResolvedValue(null);
    expect(await captureCsatReply({ ...base, organizationId: "org-a", text: "5", readConfig: async () => ON })).toBeNull();
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it("perdeu a corrida e não há resposta recente: não conta de novo", async () => {
    m.findFirst.mockResolvedValueOnce({ id: "csat-1", conversationId: "conv-old" }).mockResolvedValueOnce(null);
    m.updateMany.mockResolvedValue({ count: 0 });
    expect(await captureCsatReply({ ...base, organizationId: "org-a", text: "5", readConfig: async () => ON })).toBeNull();
  });

  it("reentrega da mesma nota (sem pedido sent, linha answered recente do mesmo contato e canal): vale como resposta, sem regravar", async () => {
    m.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ conversationId: "conv-old" });
    const out = await captureCsatReply({ ...base, organizationId: "org-a", text: "5", readConfig: async () => ON });
    expect(out).toEqual({ kind: "answered", conversationId: "conv-old", score: 5 });
    expect(m.updateMany).not.toHaveBeenCalled();
    const where = m.findFirst.mock.calls[1][0].where;
    expect(where).toMatchObject({ organizationId: "org-a", contactId: "contact-1", status: "answered", channelId: "ch-1" });
    expect(where.answeredAt.gte.getTime()).toBe(NOW.getTime() - 15 * 60_000);
  });

  it("reentrega com a corrida perdida no updateMany: também vale como resposta", async () => {
    m.findFirst.mockResolvedValueOnce({ id: "csat-1", conversationId: "conv-old" }).mockResolvedValueOnce({ conversationId: "conv-old" });
    m.updateMany.mockResolvedValue({ count: 0 });
    const out = await captureCsatReply({ ...base, organizationId: "org-a", text: "4", readConfig: async () => ON });
    expect(out).toEqual({ kind: "answered", conversationId: "conv-old", score: 4 });
  });

  it("opt-out marca opted_out e a mensagem segue o caminho normal", async () => {
    const out = await captureCsatReply({ ...base, organizationId: "org-a", text: "pare de mandar mensagem", readConfig: async () => ON });
    expect(out).toEqual({ kind: "opted_out" });
    expect(m.updateMany.mock.calls[0][0].data).toEqual({ status: "opted_out" });
  });

  it("janela de resposta configurada: usa answerWindowHours da org", async () => {
    await captureCsatReply({ ...base, organizationId: "org-a", text: "3", readConfig: async () => JSON.stringify({ enabled: true, answerWindowHours: 6 }) });
    expect(m.findFirst.mock.calls[0][0].where.sentAt.gte.getTime()).toBe(NOW.getTime() - 6 * 3_600_000);
  });

  it("erro de banco: caminho normal, nunca lança", async () => {
    m.findFirst.mockRejectedValue(new Error("db"));
    expect(await captureCsatReply({ ...base, organizationId: "org-a", text: "3", readConfig: async () => ON })).toBeNull();
  });

  it("isolamento: sem org, nada é lido", async () => {
    expect(await captureCsatReply({ ...base, organizationId: null, text: "3", readConfig: async () => ON })).toBeNull();
    expect(m.findFirst).not.toHaveBeenCalled();
  });
});

describe("resolvePostCloseInbound: a nota fica na conversa encerrada (sem ticket, sem IA, sem fluxo)", () => {
  const inbound = { contactId: "contact-1", channel: "whatsapp", channelId: "ch-1", messageType: "text", now: NOW };

  it("nota com pesquisa ligada devolve survey_answer da conversa encerrada", async () => {
    m.settings["csat.config"] = ON;
    const out = await resolvePostCloseInbound({ ...inbound, text: "4" });
    expect(out).toMatchObject({ kind: "survey_answer", score: 4, conversation: { id: "conv-old" } });
    // Não procurou conversa para ticket novo nem consultou a cortesia.
    expect(m.convFindFirst).not.toHaveBeenCalled();
  });

  it("pesquisa desligada: o '4' segue o caminho normal (mesmo comportamento de hoje)", async () => {
    const out = await resolvePostCloseInbound({ ...inbound, text: "4" });
    expect(out).toBeNull();
    expect(m.findFirst).not.toHaveBeenCalled();
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it("texto comum: nem a configuração da pesquisa é lida", async () => {
    await resolvePostCloseInbound({ ...inbound, text: "E o prazo?" });
    expect(m.settingReads).not.toHaveBeenCalledWith("csat.config");
  });

  it("mídia nunca é nota", async () => {
    m.settings["csat.config"] = ON;
    expect(await resolvePostCloseInbound({ ...inbound, messageType: "image", text: "4" })).toBeNull();
  });
});
