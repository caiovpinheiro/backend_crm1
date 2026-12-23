import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Resumo da transferência com o áudio do cliente: a transcrição já guardada
 * entra no lugar de "[Áudio]"; sem transcrição, o marcador fica e o resumo
 * diz que não havia; transcrição de outra organização nunca entra.
 */

const mocks = vi.hoisted(() => ({
  messageFindMany: vi.fn(async (_args: unknown): Promise<unknown[]> => []),
  messageCreate: vi.fn(async (_args: { data: Record<string, unknown> }) => ({ id: "m-s" })),
  generate: vi.fn(async (_args: Record<string, unknown>): Promise<{ text: string }> => ({ text: "" })),
  // chave "org:messageId" → texto; a consulta só devolve o que é da organização pedida.
  stored: new Map<string, string>(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { message: { findMany: mocks.messageFindMany, create: mocks.messageCreate } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "k", getAgentChatKey: async () => "k" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: mocks.generate }));
vi.mock("../media-understanding", async (orig) => ({
  ...(await orig<typeof import("../media-understanding")>()),
  getMediaTexts: vi.fn(async (org: string, ids: string[]) => new Map(ids.filter((id) => mocks.stored.has(`${org}:${id}`)).map((id) => [id, mocks.stored.get(`${org}:${id}`)!]))),
}));

import { normalizeV2Config } from "@/lib/ai-v2/config";
import { writeV2Summary } from "../summary";

const at = (s: string) => new Date(`2026-03-10T${s}:00.000Z`);
const row = (id: string, direction: "in" | "out", content: string, time: string, messageType = "text", organizationId = "org-1") => ({
  id, organizationId, direction, content, createdAt: at(time), authorType: direction === "out" ? "bot" : null, messageType,
});
const cfg = normalizeV2Config({ name: "Agente", tone: "t", closure: { summary: { enabled: true, verbosity: "standard" } } });
const run = (rows: unknown[], org = "org-1") => {
  mocks.messageFindMany.mockResolvedValue(rows.slice().reverse()); // a consulta vem do mais novo para o mais antigo
  return writeV2Summary({ organizationId: org, conversationId: "conv-1", agentId: "a-1", config: cfg, moment: "transfer", reason: "department" });
};
const sentToModel = () => (mocks.generate.mock.calls[0][0] as { messages: Array<{ content: string }> }).messages[0].content;

const MARCO = "boleto de março";
describe("resumo da transferência com áudio do cliente", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.stored.clear();
    mocks.generate.mockResolvedValue({ text: JSON.stringify({ motivo: "Cobrança", feito: "x", pendencia: "", resultado: "x", proximo: "x" }) });
  });

  it("áudio transcrito entra no lugar do marcador; a correção por texto vem depois, em ordem", async () => {
    mocks.stored.set("org-1:m1", `Veio uma cobrança estranha no ${MARCO}.`);
    await run([
      row("m1", "in", "[Áudio]", "10:00", "audio"),
      row("m2", "out", "Vou verificar.", "10:01"),
      row("m3", "in", "Me confundi: é a cobrança de abril, não de março.", "10:02"),
    ]);
    const h = sentToModel();
    expect(h).toContain(`Cliente: [Áudio do cliente, transcrito]: Veio uma cobrança estranha no ${MARCO}.`);
    expect(h.indexOf(MARCO)).toBeLessThan(h.indexOf("é a cobrança de abril"));
    expect(h).not.toContain("Cliente: [Áudio]");
    expect((mocks.generate.mock.calls[0][0] as { system: string }).system).toContain("vale a correção mais recente");
  });

  it("correção por áudio (3B/3B2): as duas falas chegam transcritas, mesmo sem o agente repetir o mês", async () => {
    mocks.stored.set("org-1:m1", `Cobrança estranha no ${MARCO}.`);
    mocks.stored.set("org-1:m3", "Me confundi, é a cobrança de abril.");
    await run([
      row("m1", "in", "[Áudio]", "10:00", "audio"),
      row("m2", "out", "Vou passar para o financeiro.", "10:01"),
      row("m3", "in", "[Áudio]", "10:02", "audio"),
    ]);
    const h = sentToModel();
    expect(h).toContain(MARCO);
    expect(h).toContain("abril");
    expect(h.indexOf(MARCO)).toBeLessThan(h.indexOf("abril"));
  });

  it("sem modelo (3C): o resumo de reserva usa a fala transcrita como motivo", async () => {
    mocks.stored.set("org-1:m1", `Cobrança estranha no ${MARCO}.`);
    mocks.generate.mockRejectedValue(new Error("fora do ar"));
    const text = await run([
      row("m1", "in", "[Áudio]", "10:00", "audio"),
      row("m2", "out", "Vou verificar.", "10:01"),
      row("m3", "in", "É de abril, não de março.", "10:02"),
    ]);
    expect(text).toMatch(/^Motivo: \[Áudio do cliente, transcrito\]: Cobrança estranha no boleto de março\./);
    expect(text).not.toContain("Motivo: [Áudio]");
    expect(text).toMatch(/Última fala do cliente: É de abril/); // a correção posterior aparece
  });

  it("áudio sem transcrição guardada: mantém o marcador e diz que não havia transcrição", async () => {
    const text = await run([row("m1", "in", "[Áudio]", "10:00", "audio"), row("m2", "out", "Ok.", "10:01")]);
    expect(mocks.generate).not.toHaveBeenCalled(); // conversa de 1 mensagem do cliente: sem modelo
    expect(text).toContain("Motivo: [Áudio] (sem transcrição disponível)");
    mocks.messageCreate.mockClear();
    await run([row("m1", "in", "[Áudio]", "10:00", "audio"), row("m2", "out", "Ok.", "10:01"), row("m3", "in", "e então?", "10:02")]);
    expect(sentToModel()).toContain("Cliente: [Áudio] (sem transcrição disponível)");
  });

  it("conversa só de texto: o histórico enviado ao modelo não muda e não consulta transcrições", async () => {
    const { getMediaTexts } = await import("../media-understanding");
    await run([row("m1", "in", "Não consigo entrar", "10:00"), row("m2", "out", "Tenta de novo.", "10:01"), row("m3", "in", "Continua igual", "10:02")]);
    expect((mocks.generate.mock.calls[0][0] as { system: string }).system).not.toContain("vale a correção mais recente");
    expect(getMediaTexts).not.toHaveBeenCalled();
    expect(sentToModel()).toBe("Histórico:\n[07:00] Cliente: Não consigo entrar\n[07:01] Agente: Tenta de novo.\n[07:02] Cliente: Continua igual");
  });

  it("conversa só de texto, modelo fora do ar: o Motivo não ganha \"Última fala\"", async () => {
    mocks.generate.mockRejectedValue(new Error("fora do ar"));
    const text = await run([row("m1", "in", "Quero a segunda via do boleto", "10:00"), row("m2", "out", "Ok.", "10:01"), row("m3", "in", "obrigado", "10:02")]);
    expect(text).toMatch(/^Motivo: Quero a segunda via do boleto$/m);
    expect(text).not.toContain("Última fala");
  });

  it("cross-org: transcrição de outra organização nunca entra", async () => {
    mocks.stored.set("org-2:m1", "Texto secreto de outra organização");
    mocks.stored.set("org-1:m9", "Texto da org dois"); // mesmo id guardado na org-1: só a guarda de organização impede a busca
    const text = await run([row("m1", "in", "[Áudio]", "10:00", "audio"), row("m2", "out", "Ok.", "10:01"), row("m3", "in", "e então?", "10:02")]);
    expect(text).not.toContain("secreto");
    expect(sentToModel()).not.toContain("secreto");
    expect(sentToModel()).toContain("Cliente: [Áudio] (sem transcrição disponível)");
    // Mensagem de outra organização na mesma conversa também não busca transcrição.
    mocks.generate.mockClear();
    // org recebida (org-1) difere da linha mais nova (org-2): a linha de outra org não entra.
    await run([row("m9", "in", "[Áudio]", "10:00", "audio", "org-2"), row("m2", "out", "Ok.", "10:01"), row("m3", "in", "e então?", "10:02", "text", "org-2")], "org-1");
    expect(sentToModel()).not.toContain("org dois");
    const getMediaTexts = (await import("../media-understanding")).getMediaTexts as unknown as { mock: { calls: unknown[][] } };
    expect(getMediaTexts.mock.calls.every((c) => !(c[1] as string[]).includes("m9"))).toBe(true);
  });
});
