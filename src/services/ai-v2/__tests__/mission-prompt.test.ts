import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { callV2LLM } from "../llm";
import { generateWithTools } from "@/services/ai/provider";
import type { V2AgentConfig } from "@/lib/ai-v2/types";

/**
 * Prompt efetivo por missão (Comercial, SAC, Retenção) com dados sintéticos,
 * SEM chamar o modelo (o provedor é mock e só devolve JSON fixo). Com
 * MISSION_PROMPT_OUT=<pasta>, grava os prompts e o roteiro de voz de exemplo.
 */
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: vi.fn(),
}));

vi.mock("@/services/ai/agent-key", () => ({
  getAgentApiKey: vi.fn().mockResolvedValue("api-key"),
  getAgentChatKey: vi.fn(async () => "api-key"),
  tryGetAgentAnthropicKey: vi.fn(async () => null),
}));

vi.mock("@/services/ai/knowledge-docs", () => ({
  listKnowledgeDocs: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, perPage: 25 }),
  knowledgeDocTitlesByIds: vi.fn().mockResolvedValue([]),
  knowledgeDocTitleMapByIds: vi.fn(async () => new Map<string, string>()),
}));

vi.mock("../material-attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../material-attachments")>()),
  attachmentsForDocs: vi.fn(async () => []),
}));

vi.mock("../product-card", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../product-card")>()),
  buildV2ProductCard: vi.fn(async () => null),
}));

vi.mock("@/lib/request-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/request-context")>()),
  getOrgIdOrNull: vi.fn(() => "org-1"),
}));

vi.mock("../tools", () => ({
  findV2ProductsNamedIn: vi.fn(async () => []),
  searchV2Products: vi.fn(),
  searchV2CrmRecords: vi.fn(),
  searchV2Knowledge: vi.fn(),
  listV2MessageModels: vi.fn(),
  describeV2MessageModels: vi.fn().mockResolvedValue([]),
  knowledgeChunksContaining: vi.fn(async () => []),
}));

import { voicePromptSection, voiceScriptLines, speechMatchesReply, writtenData, stripAudioTags, withVoiceIdentity, decideVoice, voiceCompanionLine, spokenVersion } from "../voice";
import { defaultV2Counters } from "../limits";
import { RETENTION_PROFILE } from "@/lib/ai-v2/profile-presets";
import { elevenLabsProvider } from "../voice-provider";
import { normalizeV2Config, v2AgentConfigSchema } from "@/lib/ai-v2/config";

function baseConfig(overrides: Partial<V2AgentConfig> = {}): V2AgentConfig {
  return {
    name: "Assistente de teste",
    model: "gpt-4o-mini",
    responseBehavior: "balanced",
    tone: "Próximo e objetivo",
    globalRules: [],
    groundingCheck: "rules",
    allowedDomains: [],
    contextFields: { contact: [], deal: [] },
    variables: [],
    entry: { confirmContact: true, onDealNotFound: "ask_identification" },
    handoff: { defaultDestination: { type: "department" }, message: "Vou transferir.", humanRequestKeywords: ["humano"] },
    closure: {},
    limits: {},
    media: {},
    sentiment: {},
    survey: {},
    themes: [],
    rules: [],
    autonomyMode: "auto",
    enabledTools: ["search_products", "search_crm_records", "knowledge_search", "list_message_models"],
    ...overrides,
  } as unknown as V2AgentConfig;
}

const OUT = process.env.MISSION_PROMPT_OUT;
const write = (name: string, text: string) => {
  if (OUT) fs.writeFileSync(path.join(OUT, name), text.endsWith("\n") ? text : `${text}\n`);
};

type Scenario = {
  file: string;
  config: Partial<V2AgentConfig>;
  contact: Record<string, unknown>;
  deal: Record<string, unknown>;
  collected?: Record<string, unknown>;
  previous: Array<{ role: "user" | "assistant"; content: string }>;
  message: string;
};

// Tudo fictício: nenhum dado real de pessoa, contato ou empresa.
const SCENARIOS: Record<"comercial" | "sac" | "retencao", Scenario> = {
  comercial: {
    file: "prompt_comercial.txt",
    config: {
      conversationProfile: "sales",
      conversationCraft: { enabled: true, mission: "commercial" },
      variables: [{ key: "condicao_vigente", value: "Parcelamento em até 3x sem juros para pedidos feitos até 20/12 (dado fictício do CRM)" }],
    },
    contact: { name: "Marina Teste", tags: ["Prova não concluída"] },
    deal: { title: "Plano Exemplo", stage: "Etapa final", tags: ["Prova liberada", "Prova não concluída"] },
    collected: { motivo: "quer começar no próximo mês", objecao: "o link da prova não abriu" },
    previous: [{ role: "assistant", content: "Oi, Marina! Conseguiu abrir o link da sua prova?" }],
    message: "[áudio transcrito] então, eu tentei abrir ontem à noite mas o link não abriu, aí desisti",
  },
  sac: {
    file: "prompt_sac.txt",
    config: { conversationProfile: "support", conversationCraft: { enabled: true, mission: "service" } },
    contact: { name: "Paulo Teste", tags: ["Chamado aberto"] },
    deal: { title: "Chamado 0000 (fictício)", stage: "Em análise", tags: ["Chamado aberto"] },
    previous: [{ role: "assistant", content: "Oi, Paulo! Vi que seu chamado segue em análise. Como posso ajudar?" }],
    message: "o pedido ainda não chegou e já passou da data",
  },
  retencao: {
    file: "prompt_retencao.txt",
    config: {
      conversationProfile: RETENTION_PROFILE.id,
      profileGuide: RETENTION_PROFILE.guide,
      profileLabel: RETENTION_PROFILE.label,
      conversationCraft: { enabled: true, mission: "retention" },
      variables: [{ key: "regra_oferta", value: "Oferta de pausa do plano só para quem tem oferta_elegivel = sim no cadastro (dado fictício)" }],
    },
    contact: { name: "Renata Teste" },
    deal: { title: "Plano Exemplo", stage: "Cliente ativo", oferta_elegivel: "não verificado" },
    previous: [{ role: "assistant", content: "Oi, Renata! Como está sendo sua experiência?" }],
    message: "quero cancelar, já decidi",
  },
};

async function effectivePrompt(s: Scenario): Promise<string> {
  const config = baseConfig(s.config);
  const result = await callV2LLM({
    agentId: "agent-1",
    config,
    context: { contact: s.contact, citableContact: s.contact, deals: [s.deal], selectedDeal: s.deal, citableDeal: s.deal, fields: config.contextFields },
    userMessage: s.message,
    stage: "active",
    previousMessages: s.previous,
    collectedVariables: s.collected,
  } as never);
  return result.systemPrompt;
}

describe("prompt efetivo por missão (dados sintéticos, sem chamar o modelo)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T15:00:00-03:00"));
    (generateWithTools as ReturnType<typeof vi.fn>).mockResolvedValue({ text: JSON.stringify({ reply: "ok", actions: [] }), inputTokens: 1, outputTokens: 1, toolCalls: [], steps: 1 });
  });
  afterEach(() => vi.useRealTimers());

  it("trecho comum presente nos três perfis, com os exemplos curtos", async () => {
    for (const s of Object.values(SCENARIOS)) {
      const p = await effectivePrompt(s);
      expect(p).toContain("# Condução da conversa");
      expect(p).toContain("Responda ao que a pessoa acabou de dizer");
      expect(p).toContain("Aproveite o que ela já contou");
      expect(p).toContain("a correção vale no lugar do dado anterior");
      expect(p).toContain("próximo passo claro");
      expect(p).toContain("Exemplo, áudio transcrito e correção");
      expect(p).toContain("Exemplo, mudança de assunto");
      expect(p).toContain("Exemplo, transferência entre frentes");
      write(s.file, p);
    }
  });

  it("cada missão traz só o seu bloco", async () => {
    const com = await effectivePrompt(SCENARIOS.comercial);
    const sac = await effectivePrompt(SCENARIOS.sac);
    const ret = await effectivePrompt(SCENARIOS.retencao);
    expect(com).toContain("# Missão (missão comercial)");
    expect(com).toContain("recuperar o acesso");
    expect(com).toContain("facilite a ação");
    expect(com).toContain("só a vigente");
    expect(com).toContain("o link da prova não abriu"); // objeção registrada chega ao prompt
    expect(com).not.toContain("# Missão (missão de atendimento)");
    expect(sac).toContain("# Missão (missão de atendimento)");
    expect(sac).toContain("Conduza até a resolução");
    expect(sac).not.toContain("Respeite a decisão de cancelar");
    expect(ret).toContain("# Missão (missão de retenção)");
    expect(ret).toContain("Respeite a decisão de cancelar");
    expect(ret).toContain("elegibilidade verificada");
    expect(ret).not.toContain("recuperar o acesso");
  });

  it("desligado por padrão: sem a configuração, o prompt não ganha nada", async () => {
    const off = await effectivePrompt({ ...SCENARIOS.sac, config: { conversationProfile: "support" } });
    expect(off).not.toContain("# Condução da conversa");
    expect(off).not.toContain("# Missão");
    const enabledNoMission = await effectivePrompt({ ...SCENARIOS.sac, config: { conversationCraft: { enabled: true } } });
    expect(enabledNoMission).toContain("# Condução da conversa");
    expect(enabledNoMission).not.toContain("# Missão");
    const disabled = await effectivePrompt({ ...SCENARIOS.sac, config: { conversationCraft: { enabled: false, mission: "retention" } } });
    expect(disabled).not.toContain("# Missão");
  });

  it("a configuração aceita só missões conhecidas e descarta o resto sem recusar o rascunho", () => {
    const ok = normalizeV2Config({ name: "A", tone: "t", conversationCraft: { enabled: true, mission: "retention" } } as never);
    expect(ok.conversationCraft).toEqual({ enabled: true, mission: "retention" });
    const bad = normalizeV2Config({ name: "A", tone: "t", conversationCraft: { enabled: true, mission: "outra" } } as never);
    expect(bad.conversationCraft?.mission).toBeUndefined();
    expect(normalizeV2Config({ name: "A", tone: "t" } as never).conversationCraft).toBeUndefined();
  });
});

// ─── Voz ────────────────────────────────────────────────────────────────

const voiceConfig = (extra: Record<string, unknown> = {}) =>
  normalizeV2Config({ name: "A", tone: "t", voice: { enabled: true, voiceId: "voz-1", mode: "agent", ...extra } } as never);

const section = (cfg: V2AgentConfig, voiceCount = 0) =>
  voicePromptSection({ config: cfg, counters: { ...defaultV2Counters(), voiceConsent: "granted", voiceCount }, clientAudioThisTurn: false, autonomous: true, hasKey: true });

/** Roteiro de exemplo (escrito à mão) para o cenário "prova pendente"; a resposta escrita é a que o motor conferiu. */
const REPLY_PROVA = "Oi, Marina! Vi que sua prova ainda está liberada. O link é https://exemplo.test/prova/abc123 e fecha em 15/12 às 18h. Quer que eu reenvie por aqui?";
const SPEECH_PROVA = "Oi, Marina! Aqui é a assistente virtual. Vi que sua prova ainda está liberada. Mandei o link e o prazo por escrito. Quer que eu reenvie?";

describe("roteiro de voz da missão", () => {
  it("desligado por padrão: o prompt de voz não muda", () => {
    const p = section(voiceConfig());
    expect(p).toContain("# Resposta por áudio");
    expect(p).not.toContain("Roteiro do áudio");
  });

  it("ligado: pt-BR falado, frases curtas, no máximo uma pergunta, dados por escrito, assistente virtual no 1º áudio", () => {
    const first = section(voiceConfig({ scriptStyle: "mission" }), 0);
    expect(first).toContain("Roteiro do áudio");
    expect(first).toContain("português do Brasil");
    expect(first).toContain("Frases curtas");
    expect(first).toContain("No máximo uma pergunta");
    expect(first).toContain("Link, data, horário e valor ficam por escrito");
    expect(first).toContain("assistente virtual");
    const later = section(voiceConfig({ scriptStyle: "mission" }), 1);
    expect(later).toContain("No máximo uma pergunta");
    expect(later).not.toContain("assistente virtual");
    expect(voiceScriptLines({}, { voiceCount: 0 })).toEqual([]);
  });

  it("com a missão, as linhas que contradiziam são trocadas, não somadas", () => {
    const base = section(voiceConfig());
    expect(base).toContain("O speech diz o mesmo que a reply");
    const m = section(voiceConfig({ scriptStyle: "mission" }), 0);
    expect(m).not.toContain("O speech diz o mesmo que a reply");
    expect(m).not.toContain("Valor, data e link o sistema manda por escrito junto");
    expect(m).toContain("salvo as exceções do roteiro");
  });

  it("a reescrita (spokenVersion) usa regras de conteúdo sem conflito com o roteiro da missão", async () => {
    const gen = vi.mocked(generateWithTools);
    gen.mockResolvedValue({ text: "ok" } as never);
    await spokenVersion({ model: "gpt-4o-mini", apiKey: "k", reply: "Oi", script: voiceScriptLines({ scriptStyle: "mission" }, { voiceCount: 0 }) });
    const sysMission = String((gen.mock.calls.at(-1)![0] as { system: string }).system);
    expect(sysMission).not.toContain("exatamente os mesmos fatos, números");
    expect(sysMission).not.toContain("Não acrescente nada que não esteja nela");
    expect(sysMission).not.toContain("Números por extenso, do jeito");
    expect(sysMission).toContain("Roteiro do áudio");
    await spokenVersion({ model: "gpt-4o-mini", apiKey: "k", reply: "Oi" });
    const sysBase = String((gen.mock.calls.at(-1)![0] as { system: string }).system);
    expect(sysBase).toContain("exatamente os mesmos fatos, números");
  });

  it("missão com companionLine=off: link, data e valor ainda vão por escrito; sem esses dados, nada", () => {
    const cfg = voiceConfig({ scriptStyle: "mission", companionLine: "off" });
    expect(voiceCompanionLine(cfg, "Fecha em 15/12 às 18h.")).not.toBeNull();
    expect(voiceCompanionLine(cfg, "Fecha em 15/12 às 18h.")).toContain("15/12");
    expect(voiceCompanionLine(cfg, "Pode me chamar quando quiser.")).toBeNull();
    expect(voiceScriptLines(cfg.voice!, { voiceCount: 1 }).join("\n")).toContain("diga só que mandou por escrito");
    // fora da missão, "off" continua sem nada por escrito
    expect(voiceCompanionLine(voiceConfig({ companionLine: "off" }), "Fecha em 15/12.")).toBeNull();
  });

  it("identificação entra antes dos limites: conta no teto por áudio e no teto diário", () => {
    const base = { counters: { voiceCount: 0, voiceConsent: "granted" } as never, modelWantsVoice: true, clientAudioThisTurn: false, autonomous: true, hasKey: true, hasOptions: false, charsToday: 0 };
    const cfg = voiceConfig({ scriptStyle: "mission", maxChars: 80, dailyCharCap: 0 });
    const reply = "Vi que sua prova está liberada para você fazer hoje mesmo, ok?"; // 62 caracteres
    const semId = decideVoice({ ...base, config: voiceConfig({ maxChars: 80 }), replyText: reply });
    expect(semId.action).toBe("speak");
    const comId = decideVoice({ ...base, config: cfg, replyText: reply });
    expect(comId.action).toBe("none"); // 62 + frase padrão passa de 80
    const cap = voiceConfig({ scriptStyle: "mission", dailyCharCap: 70 });
    expect(decideVoice({ ...base, config: cap, replyText: reply, charsToday: 0 }).action).toBe("none");
    const ok = decideVoice({ ...base, config: voiceConfig({ scriptStyle: "mission" }), replyText: reply });
    expect(ok).toMatchObject({ action: "speak", identityAdded: true });
    expect((ok as { plain: string }).plain.startsWith("Oi, aqui é")).toBe(true);
  });

  it("identityText tem tamanho máximo na config", () => {
    const base = { name: "A", tone: "t", voice: { enabled: true, voiceId: "voz-1", mode: "agent", scriptStyle: "mission" } };
    expect(v2AgentConfigSchema.safeParse({ ...base, voice: { ...base.voice, identityText: "x".repeat(121) } }).success).toBe(false);
    expect(v2AgentConfigSchema.safeParse({ ...base, voice: { ...base.voice, identityText: "x".repeat(120) } }).success).toBe(true);
  });

  it("1º áudio: a identificação é conferida em código (frase configurável), só uma vez", () => {
    const cfg = voiceConfig({ scriptStyle: "mission", identityText: "Oi, aqui é a assistente virtual da Escola Teste." });
    const sem = { spoken: "Vi que sua prova está liberada.", plain: "Vi que sua prova está liberada." };
    expect(withVoiceIdentity(cfg, { voiceCount: 0 }, sem).plain).toBe("Oi, aqui é a assistente virtual da Escola Teste. Vi que sua prova está liberada.");
    expect(withVoiceIdentity(cfg, { voiceCount: 0 }, sem).spoken).toContain("Escola Teste");
    const com = { spoken: "Oi! Sou o assistente virtual. Sua prova está liberada.", plain: "Oi! Sou o assistente virtual. Sua prova está liberada." };
    expect(withVoiceIdentity(cfg, { voiceCount: 0 }, com)).toEqual(com);
    expect(withVoiceIdentity(cfg, { voiceCount: 1 }, sem)).toEqual(sem);
    expect(withVoiceIdentity(voiceConfig(), { voiceCount: 0 }, sem)).toEqual(sem);
    expect(withVoiceIdentity(voiceConfig({ scriptStyle: "mission" }), { voiceCount: 0 }, sem).plain).toContain("assistente virtual");
  });

  it("o roteiro de exemplo da prova pendente cumpre as regras que o motor confere", () => {
    expect(speechMatchesReply(SPEECH_PROVA, REPLY_PROVA)).toBe(true);
    expect(SPEECH_PROVA).not.toMatch(/https?:|www\./);
    expect((SPEECH_PROVA.match(/\?/g) ?? []).length).toBeLessThanOrEqual(1);
    expect(SPEECH_PROVA).toContain("assistente virtual");
    for (const sentence of SPEECH_PROVA.split(/(?<=[.!?])\s+/)) expect(sentence.split(/\s+/).length).toBeLessThanOrEqual(14);
    // link, data e horário seguem por escrito, na linha que acompanha o áudio
    expect(writtenData(stripAudioTags(REPLY_PROVA))).toEqual(["https://exemplo.test/prova/abc123", "15/12", "18h"]);
    write("roteiro_voz_prova_pendente.txt", [
      "Cenário: prova pendente (dados fictícios).",
      "",
      "Resposta escrita conferida (fica no registro):",
      REPLY_PROVA,
      "",
      "Roteiro falado de exemplo (escrito à mão; NÃO é saída de modelo):",
      SPEECH_PROVA,
      "",
      `Linha escrita que acompanha o áudio: Por escrito: ${writtenData(REPLY_PROVA).join(" · ")}`,
      "",
      "Instrução de roteiro que o modelo recebe (1º áudio da conversa):",
      ...voiceScriptLines({ scriptStyle: "mission" }, { voiceCount: 0 }),
    ].join("\n"));
  });

  it("timbre, velocidade e entonação seguem a configuração de cada agente até o provedor", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => {
      calls.push(url);
      bodies.push(JSON.parse(init.body));
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }));
    try {
      const a = voiceConfig({ voiceId: "voz-calma", model: "eleven_multilingual_v2", settings: { stability: 0.8, speed: 0.9, style: 0.1 } }).voice!;
      const b = voiceConfig({ voiceId: "voz-animada", model: "eleven_multilingual_v2", settings: { stability: 0.2, speed: 1.1 } }).voice!;
      await elevenLabsProvider.synthesize({ apiKey: "k".repeat(20), voiceId: a.voiceId!, text: "oi", model: a.model, settings: a.settings });
      await elevenLabsProvider.synthesize({ apiKey: "k".repeat(20), voiceId: b.voiceId!, text: "oi", model: b.model, settings: b.settings });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls[0]).toContain("/text-to-speech/voz-calma");
    expect(calls[1]).toContain("/text-to-speech/voz-animada");
    expect(bodies[0].voice_settings).toMatchObject({ stability: 0.8, speed: 0.9, style: 0.1 });
    expect(bodies[1].voice_settings).toMatchObject({ stability: 0.2, speed: 1.1 });
  });
});
