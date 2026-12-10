import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settingFindFirst: vi.fn(),
  stepFindMany: vi.fn(),
  agentConfigFind: vi.fn(),
  resolveAgent: vi.fn(),
  idleSkip: vi.fn(),
  allowed: vi.fn(),
  gate: vi.fn(),
  convFind: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: { findFirst: mocks.settingFindFirst },
    automationStep: { findMany: mocks.stepFindMany },
    aIAgentConfig: { findUnique: mocks.agentConfigFind },
    conversation: { findUnique: mocks.convFind },
  },
}));
vi.mock("@/services/ai-v2/agent-resolver", () => ({ resolveV2AgentForConversation: mocks.resolveAgent }));
vi.mock("@/services/ai/idle-inbound", () => ({ shouldSkipNewAiForIdleInbound: mocks.idleSkip }));
vi.mock("@/services/ai/phone-allowlist", () => ({
  isContactAllowedForAi: mocks.allowed,
  normalizePhoneDigits: (raw: string | null | undefined) => {
    let d = String(raw ?? "").replace(/\D/g, "");
    if (d.startsWith("55") && d.length >= 12) d = d.slice(2);
    return d;
  },
  phoneMatchesAllowlist: (phone: string | null | undefined, allow: Set<string>) => {
    const n = String(phone ?? "").replace(/\D/g, "");
    return [...allow].some((p) => n === p || n.endsWith(p));
  },
}));
vi.mock("@/services/ai/attendance-gate", () => ({ isAiAttendanceEnabled: mocks.gate }));

import {
  AUTOMATION_PRECEDENCE_KEY,
  MESSAGE_SENDING_STEP_TYPES,
  aiWillAnswerInbound,
  automationSendsMessage,
  hasImmediateSend,
  fireMessageReceivedWithPrecedence,
  parseAutomationPrecedence,
  readAutomationPrecedence,
  resetAutomationPrecedenceCache,
} from "../automation-precedence";

beforeEach(() => {
  vi.clearAllMocks();
  resetAutomationPrecedenceCache();
  mocks.settingFindFirst.mockResolvedValue(null);
  mocks.resolveAgent.mockResolvedValue({ userId: "u", agentConfigId: "a", wasAssigned: false });
  mocks.idleSkip.mockResolvedValue(false);
  mocks.allowed.mockResolvedValue(true);
  mocks.gate.mockResolvedValue(true);
  mocks.convFind.mockResolvedValue({ contact: { phone: "5511999990000" } });
  mocks.agentConfigFind.mockResolvedValue({ simpleConfig: { name: "x", autonomyMode: "auto" } });
});

const base = { organizationId: "org-1", conversationId: "cv", contactId: "ct", userMessage: "x", aiCandidate: true };

describe("política de precedência", () => {
  it("chave e valores", () => {
    expect(AUTOMATION_PRECEDENCE_KEY).toBe("ai.automationPrecedence");
    expect(parseAutomationPrecedence(null)).toBe("both");
    expect(parseAutomationPrecedence("")).toBe("both");
    expect(parseAutomationPrecedence("lixo")).toBe("both");
    expect(parseAutomationPrecedence(" AI_FIRST ")).toBe("ai_first");
    expect(parseAutomationPrecedence("automation_first")).toBe("automation_first");
  });

  it("lista fechada de passos de envio: não inclui etiqueta, mover, atribuir, e-mail, espera", () => {
    for (const t of ["add_tag", "remove_tag", "move_stage", "assign_owner", "update_field", "send_email", "delay", "wait_for_reply", "webhook", "create_activity"]) {
      expect(MESSAGE_SENDING_STEP_TYPES).not.toContain(t);
    }
    for (const t of ["send_whatsapp_message", "send_whatsapp_template", "send_whatsapp_media", "send_whatsapp_interactive", "send_whatsapp_list", "send_whatsapp_flow", "send_product", "question"]) {
      expect(MESSAGE_SENDING_STEP_TYPES).toContain(t);
    }
  });

  it("sem linha, sem org ou com erro: both", async () => {
    expect(await readAutomationPrecedence("org-1")).toBe("both");
    expect(await readAutomationPrecedence(null)).toBe("both");
    resetAutomationPrecedenceCache();
    mocks.settingFindFirst.mockRejectedValue(new Error("falha simulada"));
    expect(await readAutomationPrecedence("org-1")).toBe("both");
  });

  const VALID: Record<string, Record<string, unknown>> = {
    send_whatsapp_message: { content: "oi" },
    question: { content: "oi?" },
    send_whatsapp_template: { templateName: "t" },
    send_whatsapp_media: { mediaUrl: "https://x/y.png" },
    send_whatsapp_interactive: { body: "b", buttons: [{ id: "1", title: "ok" }] },
    send_whatsapp_list: { body: "b", rows: [{ id: "1", title: "um" }] },
    send_whatsapp_flow: { templateName: "f" },
    add_tag: { tagName: "t" },
    set_variable: { name: "v" },
    create_conversation_note: { content: "n" },
  };
  const st = (id: string, type: string, config: Record<string, unknown> = {}) => ({ id, type, config: { ...(VALID[type] ?? {}), ...config } });
  const bare = (id: string, type: string) => ({ id, type, config: {} });
  const SEND = "send_whatsapp_message";

  it("hasImmediateSend: só envio alcançável de imediato (sem arestas, ordem do array)", () => {
    expect(hasImmediateSend([st("a", SEND)])).toBe(true);
    expect(hasImmediateSend([st("a", "add_tag"), st("b", "send_whatsapp_template")])).toBe(true);
    for (const t of ["business_hours", "condition", "delay", "wait_for_reply", "goto", "tipo_desconhecido"]) {
      expect(hasImmediateSend([st("a", t), st("b", SEND)])).toBe(false);
    }
    expect(hasImmediateSend([st("a", "add_tag"), st("b", "webhook")])).toBe(false);
    expect(hasImmediateSend([])).toBe(false);
  });

  it("hasImmediateSend: segue nextStepId como o executor (ordem de criação do canvas)", () => {
    // add_tag(pos0) -> condition(pos2) -> send(pos1): passa pela condição
    expect(
      hasImmediateSend([
        st("a", "add_tag", { nextStepId: "c" }),
        st("s", SEND),
        st("c", "condition", { nextStepId: "s" }),
      ]),
    ).toBe(false);
    // ordem do array tem condição no meio, mas a aresta pula direto ao envio
    expect(
      hasImmediateSend([
        st("a", "add_tag", { nextStepId: "s" }),
        st("c", "condition"),
        st("s", SEND),
      ]),
    ).toBe(true);
    // __none__, destino inexistente e __hasExplicitEdges sem próximo encerram
    expect(hasImmediateSend([st("a", "add_tag", { nextStepId: "__none__" }), st("s", SEND)])).toBe(false);
    expect(hasImmediateSend([st("a", "add_tag", { nextStepId: "apagado" }), st("s", SEND)])).toBe(false);
    expect(hasImmediateSend([st("a", "add_tag", { __hasExplicitEdges: true }), st("s", SEND)])).toBe(false);
    // ciclo de passagem não trava
    expect(hasImmediateSend([st("a", "add_tag", { nextStepId: "b" }), st("b", "add_tag", { nextStepId: "a" })])).toBe(false);
  });

  it("hasImmediateSend: passos que podem abortar não são passagem", () => {
    const s = st("s", SEND);
    // etapa com campos obrigatórios ou apagada aborta: move_stage fica fora da passagem
    expect(hasImmediateSend([st("m", "move_stage", { stageId: "x", continueIfNoDeal: true }), s])).toBe(false);
    expect(hasImmediateSend([st("m", "move_to_stage", { stageId: "x", continueIfNoDeal: true }), s])).toBe(false);
    // usuário apagado aborta: create_activity fora da passagem
    expect(hasImmediateSend([st("c", "create_activity", { title: "t", userId: "u1" }), s])).toBe(false);
    expect(hasImmediateSend([st("u", "update_field", { entity: "deal", field: "title", value: "x" }), s])).toBe(false);
    expect(hasImmediateSend([st("u", "update_field", { entity: "contact", field: "name", value: "x" }), s])).toBe(true);
    expect(hasImmediateSend([st("u", "update_field", { field: "name", value: "x" }), s])).toBe(true);
    expect(hasImmediateSend([st("u", "update_field", { field: "email", value: null }), s])).toBe(true);
    expect(hasImmediateSend([st("u", "update_field", { field: "lifecycleStage", value: "LEAD" }), s])).toBe(false);
    expect(hasImmediateSend([st("u", "update_field", { field: "lifecycleStage", value: "xx" }), s])).toBe(false);
    // campo personalizado (pode ter sido apagado) ou sem valor: não conta
    expect(hasImmediateSend([st("u", "update_field", { field: "campo_apagado", value: "x" }), s])).toBe(false);
    expect(hasImmediateSend([st("u", "update_field", { field: "name" }), s])).toBe(false);
    expect(hasImmediateSend([st("u", "update_field", { entity: "contact" }), s])).toBe(false);
  });

  it("hasImmediateSend: envio que o executor não entrega não conta", () => {
    const only = (t: string) => st("s", t, { channelScope: "selected", channelIds: ["A"] });
    for (const t of ["send_whatsapp_message", "send_whatsapp_template", "send_whatsapp_media", "send_whatsapp_interactive", "send_whatsapp_list", "send_whatsapp_flow", "question"]) {
      const step = only(t);
      expect(hasImmediateSend([step], { conversationChannelId: "B" })).toBe(false);
      expect(hasImmediateSend([step], { conversationChannelId: "A" })).toBe(true);
      expect(hasImmediateSend([step])).toBe(true);
    }
    expect(hasImmediateSend([st("s", SEND, { channelScope: "all", channelIds: ["A"] })], { conversationChannelId: "B" })).toBe(true);
    expect(hasImmediateSend([bare("q", "question")])).toBe(false);
    expect(hasImmediateSend([{ id: "q", type: "question", config: { content: "  " } }])).toBe(false);
    expect(hasImmediateSend([{ id: "q", type: "question", config: { message: "oi" } }])).toBe(true);
    // `content` vazio tem prioridade sobre `message` (o executor usa `??`)
    expect(hasImmediateSend([{ id: "q", type: "question", config: { content: "", message: "oi" } }])).toBe(false);
  });

  it("hasImmediateSend: envio sem campo obrigatório, para outro número ou sem texto fixo não conta", () => {
    for (const t of ["send_whatsapp_media", "send_whatsapp_interactive", "send_whatsapp_list", "send_whatsapp_template", "send_whatsapp_flow", "send_product"]) {
      expect(hasImmediateSend([bare("s", t)])).toBe(false);
    }
    expect(hasImmediateSend([st("s", "send_whatsapp_interactive", { buttons: [] })])).toBe(false);
    expect(hasImmediateSend([st("s", "send_product", { productId: "p" })])).toBe(false);
    for (const t of ["send_whatsapp_template", "send_whatsapp_media", "send_whatsapp_interactive", "send_whatsapp_list", "send_whatsapp_flow"]) {
      expect(hasImmediateSend([st("s", t)])).toBe(true);
      expect(hasImmediateSend([st("s", t, { phone: "5511999999999" })])).toBe(false);
      expect(hasImmediateSend([st("s", t, { recipient: "x" })])).toBe(false);
    }
    expect(hasImmediateSend([st("s", SEND, { content: "{{lastResponse}}" })])).toBe(false);
    expect(hasImmediateSend([st("s", SEND, { content: "oi {{contact.name}}" })])).toBe(true);
    expect(hasImmediateSend([st("a", "create_conversation_note", { content: "{{lastResponse}}" }), st("s", SEND)])).toBe(false);
  });

  it("hasImmediateSend: passagem/envio com configuração que o executor rejeita não conta", () => {
    const s = st("s", SEND, { content: "oi" });
    expect(hasImmediateSend([bare("a", "add_tag"), s])).toBe(false);
    expect(hasImmediateSend([st("a", "add_tag", { tagName: "x" }), s])).toBe(true);
    expect(hasImmediateSend([bare("a", "set_variable"), s])).toBe(false);
    expect(hasImmediateSend([st("a", "set_variable", { name: "v" }), s])).toBe(true);
    expect(hasImmediateSend([bare("a", "create_conversation_note"), s])).toBe(false);
    expect(hasImmediateSend([st("a", "create_conversation_note", { content: "n" }), s])).toBe(true);
    expect(hasImmediateSend([st("a", "create_activity", { title: "t", userId: "u", type: "XX" }), s])).toBe(false);
    expect(hasImmediateSend([st("a", "create_activity", { title: "t", userId: "u", type: "CALL" }), s])).toBe(false);
    expect(hasImmediateSend([bare("s", SEND)])).toBe(false);
    expect(hasImmediateSend([st("s", SEND, { content: "oi", phone: "5511999999999" })])).toBe(false);
  });

  it("hasImmediateSend: espelha cada throw do executor nos envios e na passagem", () => {
    const s = st("s", SEND, { content: "oi" });
    // set_variable: `name` string vazia vence `variableName` (readString ?? readString) e o executor lança.
    expect(hasImmediateSend([st("a", "set_variable", { name: "", variableName: "x" }), s])).toBe(false);
    expect(hasImmediateSend([st("a", "set_variable", { name: undefined, variableName: "x" }), s])).toBe(true);
    expect(hasImmediateSend([st("a", "set_variable", { name: 5, variableName: "x" }), s])).toBe(true);
    expect(hasImmediateSend([st("a", "set_variable", { name: "v", variableName: "" }), s])).toBe(true);
    expect(hasImmediateSend([bare("a", "set_variable"), s])).toBe(false);
    // lista: exige rows com ao menos 1 item
    expect(hasImmediateSend([st("l", "send_whatsapp_list", { rows: [] })])).toBe(false);
    expect(hasImmediateSend([st("l", "send_whatsapp_list", { rows: "x" })])).toBe(false);
    expect(hasImmediateSend([st("l", "send_whatsapp_list", { rows: undefined })])).toBe(false);
    expect(hasImmediateSend([st("l", "send_whatsapp_list")])).toBe(true);
    // corpo só de variável não conta (interativo e lista)
    expect(hasImmediateSend([st("i", "send_whatsapp_interactive", { body: "{{x}}" })])).toBe(false);
    expect(hasImmediateSend([st("i", "send_whatsapp_interactive", { body: "oi {{x}}" })])).toBe(true);
    expect(hasImmediateSend([st("l", "send_whatsapp_list", { body: "{{x}}" })])).toBe(false);
    expect(hasImmediateSend([st("l", "send_whatsapp_list", { body: "oi {{x}}" })])).toBe(true);
    // question só de variável não conta
    expect(hasImmediateSend([st("q", "question", { content: "{{x}}" })])).toBe(false);
    // template: URL de mídia do cabeçalho com variável pode resolver vazia e lançar
    expect(hasImmediateSend([st("t", "send_whatsapp_template", { headerMediaUrl: "{{dealCustomFields.x}}" })])).toBe(false);
    expect(hasImmediateSend([st("t", "send_whatsapp_template", { headerMediaUrl: "https://x/y.png" })])).toBe(true);
    // template: parâmetro de texto vazio ou com variável pode resolver vazio (botão URL lança; corpo vazio)
    const tplComp = (text: unknown, sub = "button") => [{ type: sub, ...(sub === "button" ? { sub_type: "url", index: "0" } : {}), parameters: [{ type: "text", text }] }];
    for (const bad of ["", "   ", "{{dealCustomFields.slug}}", "a-{{x}}"]) {
      expect(hasImmediateSend([st("t", "send_whatsapp_template", { templateName: "t", components: tplComp(bad) })])).toBe(false);
      expect(hasImmediateSend([st("t", "send_whatsapp_template", { templateName: "t", components: tplComp(bad, "body") })])).toBe(false);
    }
    expect(hasImmediateSend([st("t", "send_whatsapp_template", { templateName: "t", components: [{ type: "body", parameters: [{ type: "text" }] }] })])).toBe(false);
    expect(hasImmediateSend([st("t", "send_whatsapp_template", { templateName: "t", components: tplComp("abc") })])).toBe(true);
    expect(hasImmediateSend([st("t", "send_whatsapp_template", { templateName: "t", components: [{ type: "header", parameters: [{ type: "image", image: { link: "https://x/y.png" } }] }] })])).toBe(true);
    // question: o executor ignora phone/recipient e envia ao contato: conta
    expect(hasImmediateSend([st("q", "question", { content: "oi", phone: "5511999999999", recipient: "x" })])).toBe(true);
    // flow: só `flowDefinitionId` depende de formulário publicado (consulta ao banco): não conta
    expect(hasImmediateSend([st("f", "send_whatsapp_flow", { templateName: "", flowDefinitionId: "fd" })])).toBe(false);
    expect(hasImmediateSend([st("f", "send_whatsapp_flow", { templateName: "f" })])).toBe(true);
  });

  it("automationSendsMessage lê passos em ordem de posição; erro = não", async () => {
    mocks.stepFindMany.mockResolvedValue([st("a", "add_tag"), st("b", "send_whatsapp_message")]);
    expect(await automationSendsMessage("a1")).toBe(true);
    expect(mocks.stepFindMany.mock.calls[0][0].orderBy).toEqual({ position: "asc" });
    mocks.stepFindMany.mockResolvedValue([st("a", "business_hours"), st("b", "send_whatsapp_message")]);
    expect(await automationSendsMessage("a1")).toBe(false);
    mocks.stepFindMany.mockResolvedValue([]);
    expect(await automationSendsMessage("a1")).toBe(false);
    mocks.stepFindMany.mockRejectedValue(new Error("falha simulada"));
    expect(await automationSendsMessage("a1")).toBe(false);
  });
});

describe("aiWillAnswerInbound", () => {
  const input = { conversationId: "cv", contactId: "ct", userMessage: "x" };
  it("consulta sem atribuir (dryRun)", async () => {
    expect(await aiWillAnswerInbound(input)).toBe(true);
    expect(mocks.resolveAgent).toHaveBeenCalledWith("cv", { dryRun: true });
  });
  it("agente em modo sugestão (rascunho, padrão), sem config ou config inválida: false", async () => {
    mocks.agentConfigFind.mockResolvedValueOnce({ simpleConfig: { name: "x" } });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.agentConfigFind.mockResolvedValueOnce({ simpleConfig: { name: "x", autonomyMode: "suggest" } });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.agentConfigFind.mockResolvedValueOnce({ simpleConfig: null });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.agentConfigFind.mockResolvedValueOnce(null);
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.agentConfigFind.mockRejectedValueOnce(new Error("falha simulada"));
    expect(await aiWillAnswerInbound(input)).toBe(false);
  });
  it("kill switch ai.newAttendanceEnabled desligado: false", async () => {
    mocks.gate.mockResolvedValueOnce(false);
    expect(await aiWillAnswerInbound(input)).toBe(false);
  });
  it("lista de números de teste do agente: só responde a número da lista", async () => {
    mocks.agentConfigFind.mockResolvedValue({ simpleConfig: { autonomyMode: "auto", allowedPhoneNumbers: ["11988887777"] } });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.convFind.mockResolvedValue({ contact: { phone: "5511988887777" } });
    expect(await aiWillAnswerInbound(input)).toBe(true);
    mocks.convFind.mockResolvedValue({ contact: { phone: null } });
    expect(await aiWillAnswerInbound(input)).toBe(false);
  });
  it("ocioso, fora da lista, sem agente, só aviso de fila ou erro: false", async () => {
    mocks.idleSkip.mockResolvedValueOnce(true);
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.allowed.mockResolvedValueOnce(false);
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.resolveAgent.mockResolvedValueOnce(null);
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.resolveAgent.mockResolvedValueOnce({ userId: "u", agentConfigId: "a", wasAssigned: false, queueOnly: true });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.resolveAgent.mockRejectedValueOnce(new Error("falha simulada"));
    expect(await aiWillAnswerInbound(input)).toBe(false);
  });
});

describe("fireMessageReceivedWithPrecedence", () => {
  it("padrão: sem política, IA não cede, sem consulta de elegibilidade", async () => {
    const fire = vi.fn(async () => ({ enqueued: 1, sendingEnqueued: 1, suppressedSending: 0 }));
    const r = await fireMessageReceivedWithPrecedence({ ...base, fire });
    expect(fire).toHaveBeenCalledWith(undefined);
    expect(r).toMatchObject({ mode: "both", aiBlocked: false });
    expect(mocks.resolveAgent).not.toHaveBeenCalled();
  });

  it("ai_first: suppress só se a IA vai responder; IA nunca cede", async () => {
    mocks.settingFindFirst.mockResolvedValue({ value: "ai_first" });
    const fire = vi.fn(async () => undefined);
    let r = await fireMessageReceivedWithPrecedence({ ...base, fire });
    expect(fire).toHaveBeenLastCalledWith("suppress");
    expect(r.aiBlocked).toBe(false);
    mocks.resolveAgent.mockResolvedValue(null);
    r = await fireMessageReceivedWithPrecedence({ ...base, fire });
    expect(fire).toHaveBeenLastCalledWith(undefined);
    r = await fireMessageReceivedWithPrecedence({ ...base, aiCandidate: false, fire });
    expect(fire).toHaveBeenLastCalledWith(undefined);
  });

  it("automation_first: detect; só cede quando automação com envio disparou e a IA era candidata", async () => {
    mocks.settingFindFirst.mockResolvedValue({ value: "automation_first" });
    const sends = vi.fn(async () => ({ enqueued: 1, sendingEnqueued: 1, suppressedSending: 0 }));
    expect(await fireMessageReceivedWithPrecedence({ ...base, fire: sends })).toMatchObject({ aiBlocked: true, automationsSending: 1 });
    expect(sends).toHaveBeenCalledWith("detect");
    const tagOnly = vi.fn(async () => ({ enqueued: 1, sendingEnqueued: 0, suppressedSending: 0 }));
    expect((await fireMessageReceivedWithPrecedence({ ...base, fire: tagOnly })).aiBlocked).toBe(false);
    const none = vi.fn(async () => undefined);
    expect((await fireMessageReceivedWithPrecedence({ ...base, fire: none })).aiBlocked).toBe(false);
    expect((await fireMessageReceivedWithPrecedence({ ...base, aiCandidate: false, fire: sends })).aiBlocked).toBe(false);
  });

  it("erro do fire sobe ao chamador (que mantém a IA)", async () => {
    mocks.settingFindFirst.mockResolvedValue({ value: "automation_first" });
    await expect(fireMessageReceivedWithPrecedence({ ...base, fire: async () => { throw new Error("x"); } })).rejects.toThrow();
  });
});
