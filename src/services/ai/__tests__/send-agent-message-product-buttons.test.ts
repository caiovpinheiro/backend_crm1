/**
 * Envio da IA × cartão de produto com botões: imagem no cabeçalho pela mesma
 * regra do envio manual, imagem gravada na mensagem e queda para texto quando
 * o WhatsApp recusa os botões.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  resolveHeader: vi.fn(),
  metaClientFromConfig: vi.fn(),
  conversationFindUnique: vi.fn(),
  conversationUpdate: vi.fn(async () => ({})),
  messageCreate: vi.fn(),
  messageFindMany: vi.fn(async () => []),
  messageFindFirst: vi.fn(async (): Promise<unknown> => null),
  isContactAllowedForAi: vi.fn(async () => true),
  publishNewMessage: vi.fn(),
  markTyping: vi.fn(async () => {}),
  cacheGet: vi.fn(async (): Promise<unknown> => undefined),
  notifyStatus: vi.fn(),
}));
vi.mock("@/lib/webchat/s2s/callback", () => ({ notifyWebchatConversationStatus: h.notifyStatus }));

vi.mock("@/lib/meta-whatsapp/client", async (orig) => ({
  ...(await orig<typeof import("@/lib/meta-whatsapp/client")>()),
  metaClientFromConfig: h.metaClientFromConfig,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: h.conversationFindUnique, update: h.conversationUpdate },
    message: { create: h.messageCreate, findMany: h.messageFindMany, findFirst: h.messageFindFirst },
    contact: { findUnique: vi.fn(async () => ({ phone: "+5500000000000" })) },
    user: { findUnique: vi.fn(async () => ({ name: "Assistente" })) },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org-1", getRequestContext: () => undefined }));
vi.mock("@/lib/realtime-events", () => ({
  publishNewMessage: h.publishNewMessage,
  publishConversationAssignment: vi.fn(),
}));
vi.mock("@/lib/cache", () => ({ cache: { get: h.cacheGet, set: vi.fn(async () => {}) } }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageChange: vi.fn(async () => {}) }));
vi.mock("@/lib/conversation-reply-marking", () => ({
  botOutboundReplyMark: vi.fn(async () => ({ lastMessageDirection: "out", hasAgentReply: true })),
}));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: vi.fn(async () => {}) }));
vi.mock("@/lib/webchat/agent-typing", () => ({
  markWebchatAgentTyping: h.markTyping,
  WEBCHAT_AGENT_TYPING_TTL_SEC: 6,
}));
vi.mock("@/services/ai/phone-allowlist", () => ({ isContactAllowedForAi: h.isContactAllowedForAi }));
vi.mock("@/services/ai/replay-sandbox", () => ({
  isReplaySandboxActive: () => false,
  recordBlockedEffect: vi.fn(),
}));
vi.mock("@/lib/meta-whatsapp/interactive-buttons", () => ({ resolveInteractiveHeaderImage: h.resolveHeader }));

import { sendAgentMessage } from "@/services/ai/send-agent-message";

const META_CONV = {
  organizationId: "org-1",
  channel: "meta",
  channelId: "ch-1",
  channelRef: { id: "ch-1", status: "CONNECTED", name: "Meta", provider: "META_CLOUD_API", config: {} },
  assignedToId: "ai-1",
  hasHumanReply: false,
  assignedTo: { type: "AI" },
  waJid: null,
};
const IMAGE = "/api/storage/org-1/media/curso.png";
const CARD: Parameters<typeof sendAgentMessage>[0] = {
  conversationId: "conv-1",
  contactId: "ct-1",
  agentUserId: "ai-1",
  text: "Curso de Teste",
  autonomyMode: "AUTONOMOUS",
  channel: "meta",
  interactive: {
    kind: "buttons",
    body: "Curso de Teste",
    options: [{ id: "pm:btngrade:p1:deal-1", title: "Ver grade curricular" }],
    listButton: "",
    displayContent: "Curso de Teste\n[Botões: Ver grade curricular]",
    headerImageUrl: IMAGE,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  h.messageFindMany.mockResolvedValue([]);
  h.messageFindFirst.mockResolvedValue(null);
  h.conversationFindUnique.mockResolvedValue(META_CONV);
  h.messageCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "msg-1", organizationId: "org-1", conversationId: "conv-1", createdAt: new Date(), ...data }));
});

describe("sendAgentMessage × cartão de produto com botões", () => {
  it("cartão de outro item não é repetição; o mesmo cartão de novo é", async () => {
    const sendInteractiveButtons = vi.fn(async () => ({ messages: [{ id: "wamid-1" }] }));
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText: vi.fn(), sendInteractiveButtons });
    h.resolveHeader.mockResolvedValue(null);
    const card = (months: number, price: string) =>
      `Item de Teste\n\nModalidade • ${months} meses\n\nDescrição igual nos dois itens, com o mesmo texto de apresentação e o mesmo convite.\n\n12x de R$ ${price}\n\nQuer ver os detalhes ou seguir?`;
    const send = (text: string, extra: Partial<Parameters<typeof sendAgentMessage>[0]> = {}) =>
      sendAgentMessage({ ...CARD, text, interactive: { ...CARD.interactive!, body: text, displayContent: `${text}\n[Botões: Ver grade curricular]` }, ...extra });
    // Gravado como o envio grava: o texto com a lista de botões no fim.
    h.messageFindMany.mockResolvedValue([{ content: `${card(9, "214,72")}\n[Botões: Ver grade curricular]` }] as never);

    // Sem a opção, o item irmão (outro prazo, outro valor) era barrado como repetido.
    expect(await send(card(6, "223,67"))).toMatchObject({ status: "skipped", reason: "near_duplicate" });
    expect(await send(card(6, "223,67"), { dedupeExact: true })).toMatchObject({ status: "sent" });
    // O mesmo item com outro valor também é informação nova.
    expect(await send(card(9, "199,00"), { dedupeExact: true })).toMatchObject({ status: "sent" });
    // O mesmo cartão outra vez continua barrado.
    expect(await send(card(9, "214,72"), { dedupeExact: true })).toMatchObject({ status: "skipped", reason: "near_duplicate" });
  });

  it("botões com a imagem no cabeçalho, mesmo formato do envio manual; a imagem fica na mensagem gravada", async () => {
    const sendInteractiveButtons = vi.fn(async () => ({ messages: [{ id: "wamid-1" }] }));
    const sendText = vi.fn();
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText, sendInteractiveButtons });
    h.resolveHeader.mockResolvedValue({ imageMediaId: "media-1" });

    const res = await sendAgentMessage({ ...CARD });

    expect(res).toMatchObject({ status: "sent", interactive: true, headerImage: true });
    // Só imagem do storage da organização (link externo fica sem cabeçalho).
    expect(h.resolveHeader).toHaveBeenCalledWith(expect.objectContaining({ headerImageUrl: IMAGE, organizationId: "org-1", orgStorageOnly: true }));
    expect(sendInteractiveButtons).toHaveBeenCalledWith(
      "+5500000000000",
      "Curso de Teste",
      [{ id: "pm:btngrade:p1:deal-1", title: "Ver grade curricular" }],
      { imageMediaId: "media-1" },
    );
    expect(sendText).not.toHaveBeenCalled();
    expect(h.messageCreate.mock.calls[0][0].data).toMatchObject({
      messageType: "interactive",
      mediaUrl: IMAGE,
      content: "Curso de Teste\n[Botões: Ver grade curricular]",
    });
  });

  it("imagem indisponível: botões sem cabeçalho", async () => {
    const sendInteractiveButtons = vi.fn(async () => ({ messages: [{ id: "wamid-1" }] }));
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText: vi.fn(), sendInteractiveButtons });
    h.resolveHeader.mockResolvedValue(null);

    const res = await sendAgentMessage({ ...CARD });

    expect(res).toMatchObject({ status: "sent", interactive: true, headerImage: false });
    expect((sendInteractiveButtons.mock.calls[0] as unknown[])[3]).toBeUndefined();
    expect(h.messageCreate.mock.calls[0][0].data.mediaUrl).toBeUndefined();
  });

  /** Recusa definitiva da Graph (4xx com código claro): a mensagem não saiu. */
  const rejected = () => Object.assign(new Error("mídia recusada"), { name: "MetaGraphError", httpStatus: 400, code: 131053 });

  it("recusa definitiva com imagem no cabeçalho: tenta uma vez sem a imagem e mantém os botões", async () => {
    const sendInteractiveButtons = vi
      .fn()
      .mockRejectedValueOnce(rejected())
      .mockResolvedValueOnce({ messages: [{ id: "wamid-4" }] });
    const sendText = vi.fn();
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText, sendInteractiveButtons });
    h.resolveHeader.mockResolvedValue({ imageMediaId: "media-1" });

    const res = await sendAgentMessage({ ...CARD });

    expect(res).toMatchObject({ status: "sent", interactive: true, headerImage: false });
    expect(sendInteractiveButtons).toHaveBeenCalledTimes(2);
    expect(sendInteractiveButtons.mock.calls[0][3]).toEqual({ imageMediaId: "media-1" });
    expect(sendInteractiveButtons.mock.calls[1][3]).toBeUndefined();
    expect(sendText).not.toHaveBeenCalled();
    expect(h.messageCreate.mock.calls[0][0].data).toMatchObject({ messageType: "interactive" });
    expect(h.messageCreate.mock.calls[0][0].data.mediaUrl).toBeUndefined();
  });

  it.each([
    ["tempo esgotado", Object.assign(new Error("timeout"), { name: "TimeoutError" })],
    ["erro 5xx da Meta", Object.assign(new Error("indisponível"), { name: "MetaGraphError", httpStatus: 503, code: 2 })],
    ["queda de conexão", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
  ])("erro ambíguo com imagem (%s): não tenta de novo e segue o caminho de antes (texto)", async (_name, err) => {
    const sendInteractiveButtons = vi.fn(async () => { throw err; });
    const sendText = vi.fn(async () => ({ messages: [{ id: "wamid-5" }] }));
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText, sendInteractiveButtons });
    h.resolveHeader.mockResolvedValue({ imageMediaId: "media-1" });

    const res = await sendAgentMessage({ ...CARD });

    expect(sendInteractiveButtons).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ status: "sent", interactive: false });
  });

  it("WhatsApp recusou os botões também sem a imagem: vai o texto e o resultado diz que não foi interativo", async () => {
    const sendInteractiveButtons = vi.fn(async () => { throw rejected(); });
    const sendText = vi.fn(async () => ({ messages: [{ id: "wamid-2" }] }));
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText, sendInteractiveButtons });
    h.resolveHeader.mockResolvedValue({ imageMediaId: "media-1" });

    const res = await sendAgentMessage({ ...CARD });

    expect(res).toMatchObject({ status: "sent", interactive: false, headerImage: false });
    expect(sendInteractiveButtons).toHaveBeenCalledTimes(2);
    expect(sendText).toHaveBeenCalledWith("+5500000000000", "Curso de Teste");
    expect(h.messageCreate.mock.calls[0][0].data).toMatchObject({ messageType: "text", content: "Curso de Teste" });
  });

  it("lista (opções da IA) não pede imagem de cabeçalho", async () => {
    const sendInteractiveList = vi.fn(async () => ({ messages: [{ id: "wamid-3" }] }));
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText: vi.fn(), sendInteractiveList });

    await sendAgentMessage({
      ...CARD,
      interactive: { kind: "list", body: "Escolha", options: [{ id: "a", title: "A" }], listButton: "Ver", displayContent: "Escolha", headerImageUrl: IMAGE },
    });

    expect(h.resolveHeader).not.toHaveBeenCalled();
    expect(sendInteractiveList).toHaveBeenCalled();
  });
});
