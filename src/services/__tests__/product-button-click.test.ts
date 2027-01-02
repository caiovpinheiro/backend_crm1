import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  templates: vi.fn(),
  dealFindFirst: vi.fn(),
  productFindFirst: vi.fn(),
  convFindUnique: vi.fn(),
  convUpdate: vi.fn(),
  automationFindFirst: vi.fn(),
  tagFindFirst: vi.fn(),
  tagOnContactUpsert: vi.fn(),
  tagOnDealUpsert: vi.fn(),
  messageCreate: vi.fn(),
  sendText: vi.fn(),
  note: vi.fn(),
  logDept: vi.fn(),
  enqueue: vi.fn(),
  dealEvent: vi.fn(),
  getConv: vi.fn(),
  uploadMedia: vi.fn(),
  sendMediaById: vi.fn(),
  sendDocument: vi.fn(),
  readStored: vi.fn(),
  isOrgOwned: vi.fn(),
  isOfOrg: vi.fn(),
  sendTextMeta: vi.fn(),
  userFindFirst: vi.fn(),
  convUpdateMark: vi.fn(),
  botMark: vi.fn(),
  convUpdateMany: vi.fn(),
  runDist: vi.fn(),
  execManualDist: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    productMessageTemplate: { findMany: m.templates },
    deal: { findFirst: m.dealFindFirst },
    product: { findFirst: m.productFindFirst },
    conversation: { findUnique: m.convFindUnique, update: m.convUpdate, updateMany: m.convUpdateMany },
    automation: { findFirst: m.automationFindFirst },
    tag: { findFirst: m.tagFindFirst },
    tagOnContact: { upsert: m.tagOnContactUpsert },
    tagOnDeal: { upsert: m.tagOnDealUpsert },
    message: { create: m.messageCreate },
    user: { findFirst: m.userFindFirst },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org1", getRequestContext: () => null }));
vi.mock("@/services/activity-log", () => ({ userIdForFk: () => null }));
vi.mock("@/lib/conversation-reply-marking", () => ({ botOutboundReplyMark: m.botMark }));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
vi.mock("@/lib/meta-whatsapp/client", () => ({
  metaClientFromConfig: () => ({
    configured: true,
    uploadMedia: m.uploadMedia,
    sendMediaById: m.sendMediaById,
    sendDocument: m.sendDocument,
    sendText: m.sendTextMeta,
  }),
}));
vi.mock("@/lib/contact-whatsapp-target", () => ({
  getContactWhatsAppTargets: async () => ({ to: "5511999999999" }),
}));
vi.mock("@/lib/storage/read-for-send", () => ({
  isOrgOwnedStorageUrl: m.isOrgOwned,
  isStorageUrlOfOrg: m.isOfOrg,
  readStoredMediaForSend: m.readStored,
}));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: async () => {} }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageChange: async () => {} }));
vi.mock("@/lib/realtime-events", () => ({ publishOutboundNewMessage: () => {} }));
vi.mock("@/services/outbound-messaging", () => ({
  sendTextToConversation: m.sendText,
  createInternalNoteOnConversation: m.note,
}));
vi.mock("@/services/conversations", () => ({ getConversationLite: m.getConv }));
vi.mock("@/services/conversation-department-event", () => ({
  logConversationDepartmentChange: m.logDept,
}));
vi.mock("@/services/automations", () => ({ enqueueAutomation: m.enqueue }));
vi.mock("@/lib/distribution-execute-queue", () => ({ runDistributionExecuteOrInline: m.runDist }));
vi.mock("@/services/distribution", () => ({ executeManualDistribution: m.execManualDist }));
vi.mock("@/services/deals", () => ({ createDealEvent: m.dealEvent }));

import { GRADE_UNAVAILABLE_TEXT, handleProductButtonClick } from "../product-button-click";

const base = {
  organizationId: "org1",
  conversationId: "conv1",
  contactId: "contact1",
  buttonTitle: null,
};

function setButtons(buttons: unknown[]) {
  m.templates.mockResolvedValue([{ id: "t1", buttons }]);
}

describe("handleProductButtonClick", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.dealFindFirst.mockImplementation(async ({ where }: { where: { id?: string; contactId?: string } }) =>
      where.id === "deal1" && where.contactId === "contact1" ? { id: "deal1" } : null,
    );
    m.productFindFirst.mockResolvedValue({ name: "Curso X", courseConfig: null });
    m.convFindUnique.mockResolvedValue({
      departmentId: "old",
      assignedToId: "u1",
      contactId: "contact1",
      externalId: null,
    });
    m.sendText.mockResolvedValue({ ok: true });
    m.convUpdate.mockResolvedValue({});
    m.sendTextMeta.mockResolvedValue({ messages: [{ id: "wamid-t" }] });
    m.userFindFirst.mockResolvedValue({ id: "realUser" });
    m.botMark.mockResolvedValue({ lastMessageDirection: "out", hasAgentReply: true });
    m.note.mockResolvedValue({ ok: true });
    m.tagFindFirst.mockResolvedValue({ id: "tag1" });
    m.getConv.mockResolvedValue({
      id: "conv1",
      contactId: "contact1",
      channelId: "ch1",
      organizationId: "org1",
      channelRef: { config: {} },
    });
    m.messageCreate.mockResolvedValue({
      id: "msg1",
      organizationId: "org1",
      conversationId: "conv1",
      externalId: "wamid",
      createdAt: new Date(),
    });
    m.isOrgOwned.mockReturnValue(true);
    m.isOfOrg.mockReturnValue(true);
    m.readStored.mockResolvedValue({ buffer: Buffer.from("pdf"), mimeType: "application/pdf", fileName: "g.pdf" });
    m.uploadMedia.mockResolvedValue("media1");
    m.sendMediaById.mockResolvedValue({ messages: [{ id: "wamid" }] });
    m.convUpdateMany.mockResolvedValue({ count: 1 });
    m.runDist.mockImplementation(async (_payload: unknown, inline: () => Promise<unknown>) => ({
      kind: "result",
      result: await inline(),
    }));
    m.execManualDist.mockResolvedValue({ success: true, reason: "ASSIGNED", selectedUserId: "h1" });
  });

  it("move_queue em ticket da IA: libera a IA e distribui no departamento novo (como a transferência do inbox)", async () => {
    setButtons([
      { id: "b2", label: "Falar", kind: "custom", actions: [{ type: "move_queue", departmentId: "dep1" }] },
    ]);
    m.convFindUnique.mockResolvedValue({
      departmentId: "old",
      assignedToId: "ai-user",
      assignedTo: { type: "AI" },
      contactId: "contact1",
      externalId: null,
    });
    const order: string[] = [];
    m.convUpdateMany.mockImplementation(async () => {
      order.push("release");
      return { count: 1 };
    });
    m.runDist.mockImplementation(async (_p: unknown, inline: () => Promise<unknown>) => {
      order.push("distribute");
      return { kind: "result", result: await inline() };
    });
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:deal1" });
    expect(r.actionsRun).toEqual(["move_queue"]);
    expect(m.convUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { departmentId: "dep1" } }));
    expect(m.logDept).toHaveBeenCalledWith(expect.objectContaining({ toDepartmentId: "dep1", fromAssigneeId: "ai-user" }));
    expect(m.convUpdateMany).toHaveBeenCalledWith({
      where: { id: "conv1", assignedToId: "ai-user" },
      data: { assignedToId: null },
    });
    expect(m.runDist).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org1",
        triggerSource: "MANUAL",
        conversationId: "conv1",
        contactId: "contact1",
        departmentId: "dep1",
        departmentIds: ["dep1"],
        reassign: true,
      }),
      expect.any(Function),
    );
    expect(m.execManualDist).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv1", departmentId: "dep1", departmentIds: ["dep1"], reassign: true }),
    );
    expect(order).toEqual(["release", "distribute"]);
  });

  it("move_queue em ticket de humano: não libera, mas distribui no departamento novo", async () => {
    setButtons([
      { id: "b2", label: "Falar", kind: "custom", actions: [{ type: "move_queue", departmentId: "dep1" }] },
    ]);
    m.convFindUnique.mockResolvedValue({
      departmentId: "old",
      assignedToId: "u1",
      assignedTo: { type: "HUMAN" },
      contactId: "contact1",
      externalId: null,
    });
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:deal1" });
    expect(r.actionsRun).toEqual(["move_queue"]);
    expect(m.convUpdateMany).not.toHaveBeenCalled();
    expect(m.runDist).toHaveBeenCalledWith(expect.objectContaining({ departmentId: "dep1" }), expect.any(Function));
  });

  it("id que não é de botão de produto: handled false", async () => {
    const r = await handleProductButtonClick({ ...base, replyId: "outro" });
    expect(r).toEqual({ handled: false, actionsRun: [], errors: [] });
  });

  it("grade com grade: envia documento", async () => {
    setButtons([{ id: "b1", label: "Ver grade curricular", kind: "grade" }]);
    m.productFindFirst.mockResolvedValue({
      name: "Curso X",
      courseConfig: { gradeUrl: "/api/storage/org1/automation-media/g.pdf", gradeFileName: "Grade.pdf" },
    });
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b1:prod1:deal1" });
    expect(m.sendMediaById).toHaveBeenCalledWith(
      "5511999999999", "media1", "document", undefined, "Grade.pdf", undefined, undefined,
    );
    expect(m.messageCreate).toHaveBeenCalled();
    expect(m.sendText).not.toHaveBeenCalled();
    expect(r.actionsRun).toEqual(["grade"]);
    expect(r.errors).toEqual([]);
    expect(r.documentSent).toBe(true);
  });

  it("grade sem grade: texto de indisponível como bot, sem marca humana", async () => {
    setButtons([{ id: "b1", label: "Ver grade curricular", kind: "grade" }]);
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b1:prod1:deal1" });
    expect(m.sendTextMeta).toHaveBeenCalledWith("5511999999999", "No momento a grade deste curso não está disponível.", undefined);
    expect(m.messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ authorType: "bot", content: GRADE_UNAVAILABLE_TEXT, messageType: "text" }),
      }),
    );
    const upd = m.convUpdate.mock.calls.map((c) => c[0].data);
    expect(upd.some((d) => d.hasHumanReply)).toBe(false);
    expect(m.sendText).not.toHaveBeenCalled();
    expect(m.sendMediaById).not.toHaveBeenCalled();
    expect(r.errors).toEqual([]);
    expect(r.documentSent).toBeUndefined();
  });

  it("grade: envio falhou, documentSent ausente", async () => {
    setButtons([{ id: "b1", label: "Ver grade curricular", kind: "grade" }]);
    m.productFindFirst.mockResolvedValue({
      name: "Curso X",
      courseConfig: { gradeUrl: "/api/storage/org1/automation-media/g.pdf", gradeFileName: "Grade.pdf" },
    });
    m.sendMediaById.mockRejectedValueOnce(new Error("meta"));
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b1:prod1:deal1" });
    expect(r.errors).toHaveLength(1);
    expect(r.documentSent).toBeUndefined();
  });

  it("grade de outra org: trata como indisponível", async () => {
    setButtons([{ id: "b1", label: "Ver grade curricular", kind: "grade" }]);
    m.productFindFirst.mockResolvedValue({
      name: "Curso X",
      courseConfig: { gradeUrl: "/api/storage/outra/automation-media/g.pdf", gradeFileName: null },
    });
    m.isOfOrg.mockReturnValue(false);
    await handleProductButtonClick({ ...base, replyId: "pm:b1:prod1:deal1" });
    expect(m.readStored).not.toHaveBeenCalled();
    expect(m.sendTextMeta).toHaveBeenCalled();
  });

  it("custom [move_queue, add_tag, add_note]: roda as três em ordem + evento", async () => {
    setButtons([
      {
        id: "b2",
        label: "Falar",
        kind: "custom",
        actions: [
          { type: "move_queue", departmentId: "dep1" },
          { type: "add_tag", tagId: "tag1" },
          { type: "add_note", text: "nota" },
        ],
      },
    ]);
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:deal1" });
    expect(r.actionsRun).toEqual(["move_queue", "add_tag", "add_note"]);
    expect(m.convUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { departmentId: "dep1" } }));
    expect(m.logDept).toHaveBeenCalledWith(expect.objectContaining({ toDepartmentId: "dep1", fromDepartmentId: "old" }));
    expect(m.tagOnContactUpsert).toHaveBeenCalled();
    expect(m.tagOnDealUpsert).toHaveBeenCalled();
    expect(m.note).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "nota",
        dealId: "deal1",
        actor: expect.objectContaining({ id: "realUser", name: "Sistema" }),
      }),
    );
    expect(m.dealEvent).toHaveBeenCalledWith(
      "deal1",
      null,
      "PRODUCT_BUTTON_CLICKED",
      { buttonLabel: "Falar", productName: "Curso X", actions: ["move_queue", "add_tag", "add_note"] },
      { type: "SYSTEM", label: "Sistema" },
    );
  });

  it("move_queue lança: add_tag e add_note ainda rodam", async () => {
    setButtons([
      {
        id: "b2",
        label: "Falar",
        kind: "custom",
        actions: [
          { type: "move_queue", departmentId: "dep1" },
          { type: "add_tag", tagId: "tag1" },
          { type: "add_note", text: "nota" },
        ],
      },
    ]);
    m.convUpdate.mockRejectedValueOnce(new Error("boom"));
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:deal1" });
    expect(r.actionsRun).toEqual(["add_tag", "add_note"]);
    expect(r.errors).toHaveLength(1);
    expect(m.note).toHaveBeenCalled();
  });

  it("botão inexistente: handled true, sem ações, mas registra o clique no negócio", async () => {
    setButtons([{ id: "outro", label: "X", kind: "grade" }]);
    const r = await handleProductButtonClick({ ...base, buttonTitle: "Falar", replyId: "pm:b9:prod1:deal1" });
    expect(r).toEqual({
      handled: true,
      actionsRun: [],
      errors: [],
      failure: { buttonLabel: "Falar", productName: "Curso X", document: false, unconfirmed: false },
    });
    expect(m.dealEvent).toHaveBeenCalledWith(
      "deal1",
      null,
      "PRODUCT_BUTTON_CLICKED",
      { buttonLabel: "Falar", productName: "Curso X", actions: [], reason: "button_not_found" },
      { type: "SYSTEM", label: "Sistema" },
    );
  });

  it("dealId de outro contato: cai no aberto mais recente do contato", async () => {
    setButtons([{ id: "b2", label: "T", kind: "custom", actions: [{ type: "add_tag", tagId: "tag1" }] }]);
    m.dealFindFirst.mockImplementation(async ({ where }: { where: { id?: string; contactId?: string; status?: string } }) =>
      where.id ? (where.contactId === "contact1" ? null : { id: "deal1" }) : { id: "dealOpen" },
    );
    await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:deal1" });
    expect(m.dealFindFirst.mock.calls[0][0].where).toEqual(expect.objectContaining({ id: "deal1", contactId: "contact1" }));
    expect(m.tagOnDealUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { dealId: "dealOpen", tagId: "tag1" } }),
    );
  });

  it("dealId inexistente: usa o aberto mais recente", async () => {
    setButtons([{ id: "b2", label: "T", kind: "custom", actions: [{ type: "add_tag", tagId: "tag1" }] }]);
    m.dealFindFirst.mockImplementation(async ({ where }: { where: { id?: string; status?: string } }) =>
      where.id ? null : where.status === "OPEN" ? { id: "dealOpen" } : null,
    );
    await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:ghost" });
    expect(m.tagOnDealUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { dealId: "dealOpen", tagId: "tag1" } }),
    );
    expect(m.dealEvent).toHaveBeenCalledWith("dealOpen", null, "PRODUCT_BUTTON_CLICKED", expect.anything(), expect.anything());
  });

  it("sem negócio aberto: sem tagOnDeal nem evento, sem erro", async () => {
    setButtons([{ id: "b2", label: "T", kind: "custom", actions: [{ type: "add_tag", tagId: "tag1" }] }]);
    m.dealFindFirst.mockResolvedValue(null);
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:ghost" });
    expect(m.tagOnContactUpsert).toHaveBeenCalled();
    expect(m.tagOnDealUpsert).not.toHaveBeenCalled();
    expect(m.dealEvent).not.toHaveBeenCalled();
    expect(r.errors).toEqual([]);
    expect(r.actionsRun).toEqual(["add_tag"]);
  });

  it("start_automation ativa e manual: enfileira", async () => {
    setButtons([{ id: "b2", label: "T", kind: "custom", actions: [{ type: "start_automation", automationId: "a1" }] }]);
    m.automationFindFirst.mockResolvedValue({ id: "a1", active: true, triggerType: "manual", allowManualRun: false });
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:deal1" });
    expect(m.enqueue).toHaveBeenCalledWith("a1", {
      contactId: "contact1",
      dealId: "deal1",
      event: "manual",
      data: { conversationId: "conv1", dealId: "deal1", manuallyTriggered: true, triggeredBy: "product_button" },
    });
    expect(r.actionsRun).toEqual(["start_automation"]);
  });

  it("start_automation que deixou de ser manual: não enfileira e registra erro", async () => {
    setButtons([{ id: "b2", label: "T", kind: "custom", actions: [{ type: "start_automation", automationId: "a1" }] }]);
    m.automationFindFirst.mockResolvedValue({ id: "a1", active: true, triggerType: "message_received", allowManualRun: false });
    const r = await handleProductButtonClick({ ...base, replyId: "pm:b2:prod1:deal1" });
    expect(m.enqueue).not.toHaveBeenCalled();
    expect(r.errors).toHaveLength(1);
    expect(r.actionsRun).toEqual([]);
  });

  describe("toque nunca fica sem resultado", () => {
    const graph = (code: number, httpStatus = 400) =>
      Object.assign(new Error("recusado"), { name: "MetaGraphError", code, httpStatus });
    const document = () => {
      setButtons([{ id: "b1", label: "Ver arquivo", kind: "grade" }]);
      m.productFindFirst.mockResolvedValue({
        name: "Item X",
        courseConfig: { gradeUrl: "/api/storage/org1/automation-media/g.pdf", gradeFileName: "a.pdf" },
      });
    };
    const click = () => handleProductButtonClick({ ...base, replyId: "pm:b1:prod1:deal1" });
    const reason = () => m.dealEvent.mock.calls[0][3].reason as string;

    it("ação que lança: motivo no evento, sem URL nem telefone, e failure", async () => {
      document();
      m.sendMediaById.mockRejectedValue(new Error("falhou para +55 11 99999-9999 em https://x.test/a.pdf"));
      const r = await click();
      expect(m.sendMediaById).toHaveBeenCalledTimes(1); // ambíguo: não reenvia
      expect(reason()).toBe("grade:send: falhou para # em …");
      expect(r.failure).toEqual({ buttonLabel: "Ver arquivo", productName: "Item X", document: true, unconfirmed: true });
    });

    it("arquivo ausente: tenta duas vezes, motivo sem caminho", async () => {
      document();
      m.readStored.mockResolvedValue(null);
      const r = await click();
      expect(m.readStored).toHaveBeenCalledTimes(2);
      expect(reason()).toBe("grade: arquivo da grade não encontrado no storage");
      expect(r.failure?.unconfirmed).toBe(false);
    });

    it("upload falha uma vez: o documento sai na segunda, sem motivo nem failure", async () => {
      document();
      m.uploadMedia.mockRejectedValueOnce(graph(131000, 500));
      const r = await click();
      expect(m.uploadMedia).toHaveBeenCalledTimes(2);
      expect(m.sendMediaById).toHaveBeenCalledTimes(1);
      expect(r).toEqual({ handled: true, actionsRun: ["grade"], errors: [], documentSent: true });
      expect(reason()).toBeUndefined();
    });

    it("limite de taxa no envio: reenvia uma vez", async () => {
      document();
      m.sendMediaById.mockRejectedValueOnce(graph(131056));
      const r = await click();
      expect(m.sendMediaById).toHaveBeenCalledTimes(2);
      expect(r.documentSent).toBe(true);
    });

    it("recusa definitiva: não reenvia e diz que não saiu", async () => {
      document();
      m.sendMediaById.mockRejectedValue(graph(131053));
      const r = await click();
      expect(m.sendMediaById).toHaveBeenCalledTimes(1);
      expect(reason()).toBe("grade:send: meta_131053_http_400");
      expect(r.failure?.unconfirmed).toBe(false);
    });

    it("documento saiu e só o registro falhou: não é failure", async () => {
      document();
      m.messageCreate.mockRejectedValueOnce(new Error("banco"));
      const r = await click();
      expect(r.failure).toBeUndefined();
      expect(m.sendMediaById).toHaveBeenCalledTimes(1);
    });
  });
});
