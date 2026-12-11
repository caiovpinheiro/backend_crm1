/**
 * Executor do corpus de regressão determinística (E1.0).
 *
 * Roda `processV2Turn` de verdade, turno a turno, com:
 * - o modelo substituído pelo LLM roteirizado (`scripted-llm.ts`);
 * - o banco substituído pelo banco em memória (`fake-db.ts`), semeado com o
 *   caso (conversa, agente, histórico, estado);
 * - os efeitos externos substituídos por gravadores: envio ao canal,
 *   executor de ações, transferência, distribuição, criação de negócio,
 *   resumo, log do turno.
 *
 * O motor não sabe que está no corpus: nenhum gancho de produção foi
 * acrescentado. A troca acontece só pelos `vi.mock` do arquivo de teste,
 * que pedem as implementações daqui.
 *
 * Saída: um `DecisionRecord` por turno, só com decisões determinísticas.
 */

import { vi } from "vitest";

import { conversationProfileOf } from "../../conversation-profile";

import type { CorpusCase, CorpusTurn, DecisionRecord } from "./contract";
import { createFakeDb } from "./fake-db";
import { classifyModelCall, createScriptedLlm, deterministicEmbedding } from "./scripted-llm";

/** Ids internos de um caso. Não aparecem no registro de decisão. */
export type CorpusIds = {
  org: string;
  conversation: string;
  previousConversation: string;
  contact: string;
  agent: string;
  agentUser: string;
  pipeline: string;
  stage: string;
  state: string;
};

/** Ids fixos do banco em memória (camada 1). O Postgres (camada 2) usa ids únicos por execução. */
export const IDS: CorpusIds = {
  org: "org-corpus",
  conversation: "conv-corpus",
  previousConversation: "conv-anterior-corpus",
  contact: "contato-corpus",
  agent: "agente-corpus",
  agentUser: "usuario-agente-corpus",
  pipeline: "funil-corpus",
  stage: "etapa-inicial-corpus",
  state: "estado-corpus",
};

type Row = Record<string, unknown>;
/** Linhas a semear, por modelo do Prisma (nomes de modelo como no client). */
export type SeedSpec = Record<string, Row[]>;

/**
 * Onde o caso roda. A camada 1 usa o banco em memória; a camada 2 usa um
 * Postgres local temporário (`pg-backend.ts`). O motor e o registro de
 * decisão são os mesmos nos dois.
 */
export interface CorpusBackend {
  readonly kind: "memoria" | "postgres";
  /** Ids do próximo caso (o Postgres gera ids únicos por execução). */
  newIds(caseId: string): CorpusIds;
  load(spec: SeedSpec): Promise<void>;
  addMessage(row: Row): Promise<void>;
  stateRow(): Promise<Row | undefined>;
  /** Escritas feitas pelo motor no turno ("modelo.operação"); o Postgres não grava e devolve null. */
  takeWrites(): string[] | null;
}

export function memoryBackend(db = createFakeDb()): CorpusBackend & { db: ReturnType<typeof createFakeDb> } {
  return {
    kind: "memoria",
    db,
    newIds: () => IDS,
    load: async (spec) => db.reset(spec),
    addMessage: async (row) => {
      const rows = db.tables.get("message") ?? [];
      rows.push(row);
      db.tables.set("message", rows);
    },
    stateRow: async () => (db.tables.get("aISimpleConversationState") ?? [])[0],
    takeWrites: () => {
      const out = [...new Set(db.writes)].sort();
      db.writes.length = 0;
      return out;
    },
  };
}

/** Quarta-feira, 14h no horário de Brasília: dentro do horário comercial padrão. */
export const DEFAULT_NOW = "2026-11-25T14:00:00-03:00";

/**
 * Ações que o executor real entrega ao cliente (mensagem fixa, mensagem
 * pronta, modelo do WhatsApp, formulário, cartão, anexo): contam como envio.
 */
export const OUTBOUND_ACTION_TYPES = new Set(["send_message", "send_message_model", "send_whatsapp_template", "send_whatsapp_flow", "send_product", "send_material_attachment"]);

/** Categorias do rastro que são guardas (bloqueiam, cortam, reescrevem ou param). */
export const GUARD_CATEGORIES = new Set(["verificação", "guarda", "limites", "parada", "dados sensíveis"]);

type TraceEntry = { step: string; detail: string };

/** Parâmetros de ação que vêm da configuração (ids e nomes): entram no registro. Valores livres (texto, valor de campo) não. */
const SAFE_ACTION_KEYS = ["entity", "field", "key", "stageId", "tag", "modelId", "flowId", "productId", "themeId", "score"] as const;

/** "move_stage(stageId=etapa-x)": tipo com os parâmetros seguros, em ordem fixa. */
export function actionDetail(action: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const k of SAFE_ACTION_KEYS) {
    const v = action[k];
    if (typeof v === "string" || typeof v === "number") parts.push(`${k}=${v}`);
  }
  if (Array.isArray(action.options)) parts.push(`options=${action.options.length}`);
  const dest = action.destination as { type?: string; id?: string } | undefined;
  if (dest && typeof dest.type === "string") parts.push(`destination=${dest.type}${dest.id ? `:${dest.id}` : ""}`);
  return `${String(action.type ?? "?")}(${parts.join(",")})`;
}

type Capture = {
  sentTexts: number;
  /** Envios feitos pelo executor de ações (tipos de `OUTBOUND_ACTION_TYPES` com sucesso). */
  sentByActions: number;
  executorActions: string[];
  executorDetails: string[];
  handoffs: Array<{ type: string; id: string | null }>;
  /**
   * O que a transferência levou, vindo da configuração (`handoffRoutingOptions`): modo de propriedade do destino
   * e "manter dono do negócio". Só entra no registro quando a configuração define algum dos dois.
   */
  handoffRouting: Array<{ ownership: string | null; keepDealOwner: boolean | null }>;
  /** Ferramentas oferecidas ao modelo na primeira chamada principal (decisão do motor). */
  offeredTools: string[] | null;
  /** Buscas que o próprio motor faz (pré-busca na base, produtos citados), com argumentos estruturais. */
  lookups: string[];
  /** Títulos das seções do prompt da primeira chamada principal. */
  promptSections: string[] | null;
  dealsCreated: number;
  distributions: number;
  logs: Array<Record<string, unknown>>;
  trace: TraceEntry[];
  facts: Record<string, unknown>;
};

function emptyCapture(): Capture {
  return { sentTexts: 0, sentByActions: 0, executorActions: [], executorDetails: [], handoffs: [], handoffRouting: [], offeredTools: null, lookups: [], promptSections: null, dealsCreated: 0, distributions: 0, logs: [], trace: [], facts: {} };
}

const defaultBackend = memoryBackend();

export const session = {
  current: null as CorpusCase | null,
  turn: null as CorpusTurn | null,
  /** Banco em memória da camada 1 (também é o `prisma` dos mocks da camada 1). */
  db: defaultBackend.db,
  backend: defaultBackend as CorpusBackend,
  ids: IDS,
  /** Mensagens enviadas no caso (para ids sequenciais). */
  outCount: 0,
  llm: createScriptedLlm(),
  cap: emptyCapture(),
  /** Relógio do caso (ms). Avança 1 s a cada envio e 2 min a cada turno. */
  clock: 0,
};

// ---------------------------------------------------------------------------
// Implementações que os vi.mock do teste entregam no lugar dos módulos reais.
// ---------------------------------------------------------------------------

/** `@/services/ai/provider` */
export const providerMock = {
  generateWithTools: vi.fn(async (args: { system: string; tools?: Record<string, unknown> }) => {
    if (session.cap.offeredTools === null && classifyModelCall(args.system) === "principal") {
      session.cap.offeredTools = Object.keys(args.tools ?? {}).sort();
      // Só os títulos ("# …"), com dígitos neutralizados (datas e horas do prompt).
      session.cap.promptSections = String(args.system ?? "")
        .split("\n")
        .filter((line) => /^# \S/.test(line))
        .map((line) => line.replace(/\d+/g, "#").trim());
    }
    return session.llm.generate(args);
  }),
  embedTexts: vi.fn(async (texts: string[]) => ({ embeddings: texts.map(deterministicEmbedding), tokens: 0 })),
  transcribeWithOpenAI: vi.fn(async () => {
    throw new Error("corpus: transcrição não simulada");
  }),
  clearEmbedCache: vi.fn(),
  resetAIProviderCache: vi.fn(),
};

/** Grava o passo e chama o rastro real (que alimenta o log do turno). */
export function captureTrace(step: string, detail: string): void {
  session.cap.trace.push({ step, detail });
}

export function captureFact(key: string, value: unknown, opts?: { keepFirst?: boolean }): void {
  if (opts?.keepFirst && session.cap.facts[key] !== undefined) return;
  session.cap.facts[key] = value;
}

/** `../actions` (envio e executor). O executor real só despacha por tipo; aqui o despacho é gravado. */
export const actionsMock = {
  sendV2TextMessage: vi.fn(async (args: { text: string; conversationId: string }) => {
    if (!args.text?.trim()) return { sent: false, reason: "empty" };
    const failure = session.turn?.sendFailure;
    if (failure) return { sent: false, reason: failure };
    session.cap.sentTexts += 1;
    session.clock += 1000;
    session.outCount += 1;
    await session.backend.addMessage(messageRow({ id: `${session.ids.conversation}-saida-${session.outCount}`, direction: "out", authorType: "bot", content: args.text, createdAt: new Date(session.clock) }));
    return { sent: true };
  }),
  executeV2Actions: vi.fn(async (actions: Array<{ type: string; themeId?: string; options?: unknown[] }>) => {
    const failing = new Set(session.turn?.failingActions ?? []);
    const results = actions.map((action) => {
      session.cap.executorActions.push(action.type);
      session.cap.executorDetails.push(actionDetail(action as Record<string, unknown>));
      if (failing.has(action.type)) return { action, ok: false, error: "corpus: falha simulada" };
      if (OUTBOUND_ACTION_TYPES.has(action.type)) session.cap.sentByActions += 1;
      if (action.type === "set_theme") return { action, ok: true, themeId: action.themeId };
      if (action.type === "ask_with_options") return { action, ok: true, options: action.options ?? [] };
      return { action, ok: true };
    });
    const okOf = (t: string) => results.find((r) => r.action.type === t && r.ok);
    return {
      results,
      // Mesma regra do despacho real: o tipo decide, o resultado não.
      anyHandoff: actions.some((a) => a.type === "handoff"),
      anyClose: actions.some((a) => a.type === "close_conversation"),
      themeId: (okOf("set_theme") as { themeId?: string } | undefined)?.themeId,
      askOptions: (okOf("ask_with_options") as { options?: unknown[] } | undefined)?.options,
    };
  }),
  applyV2ClosureFieldUpdates: vi.fn(async () => []),
};

/** `../handoff` (só `simpleHandoff`; `leadsHandoffOption` é o real). */
export const handoffMock = {
  simpleHandoff: vi.fn(async (args: { destination: { type: string; id?: string }; ownership?: string; keepDealOwner?: boolean | null }) => {
    session.cap.handoffs.push({ type: args.destination.type, id: args.destination.id ?? null });
    session.cap.handoffRouting.push({ ownership: args.ownership ?? null, keepDealOwner: args.keepDealOwner ?? null });
    return { ok: true as const };
  }),
};

/** `../context`: o cadastro vem do caso, já com o recorte de campos da config. */
export const contextMock = {
  loadV2Context: vi.fn(async (args: { config: { contextFields?: unknown }; selectedDealId?: string }) => {
    const crm = session.current!.crm;
    const deals = crm.deals ?? [];
    const selectedId = args.selectedDealId ?? crm.selectedDealId ?? (deals.length === 1 ? (deals[0].id as string) : undefined);
    const selectedDeal = (deals.find((d) => d.id === selectedId) as Record<string, unknown> | undefined) ?? null;
    return {
      contact: crm.contact,
      deals,
      selectedDeal,
      dealId: selectedDeal ? (selectedDeal.id as string) : undefined,
      contactId: session.ids.contact,
      fields: args.config.contextFields ?? { contact: [], deal: [] },
      exposure: { contact: [], deal: [] },
      dealSelectionReason: selectedDeal ? "corpus" : "sem negócio",
    };
  }),
};

/**
 * `../summary`: escrever e atualizar o resumo chamam o modelo e ficam
 * desligados. Carregar o resumo anterior (`loadPriorV2Summary`) roda de
 * verdade sobre o banco em memória (caso com `priorSummary`).
 */
export const summaryMock = {
  writeV2Summary: vi.fn(async () => null),
  updateRunningSummary: vi.fn(async () => null),
};

/** `../log`: guarda os argumentos (stage, owner, ações descartadas, ferramentas). */
export const logMock = {
  logV2Turn: vi.fn(async (args: Record<string, unknown>) => {
    session.cap.logs.push(args);
  }),
};

export const dealsMock = {
  createDeal: vi.fn(async () => {
    session.cap.dealsCreated += 1;
    return { id: `negocio-criado-${session.cap.dealsCreated}` };
  }),
  updateDeal: vi.fn(async () => ({})),
};

export const distributionMock = {
  maybeDistributeNewInboundTicket: vi.fn(async () => {
    session.cap.distributions += 1;
  }),
  executeDistribution: vi.fn(async () => {
    session.cap.distributions += 1;
  }),
};

export const conversationsMock = {
  resolveConversationsInline: vi.fn(async () => ({ updated: 1, missing: 0 })),
};

export const attendanceMock = {
  isAiAttendanceEnabled: vi.fn(async () => session.current?.aiAttendanceEnabled !== false),
  // A posse da conversa lê o interruptor sem cache imediatamente antes de cada efeito.
  isAiAttendanceEnabledFresh: vi.fn(async () => session.current?.aiAttendanceEnabled !== false),
};

/**
 * Assinatura estrutural de uma busca do motor: nº de documentos liberados,
 * limite e similaridade mínima. A consulta em si não entra: é derivada do
 * texto do cliente (comparar seria comparar texto).
 */
function lookupSignature(name: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {};
  const parts: string[] = [];
  if (Array.isArray(a.allowedDocIds)) parts.push(`docs=${[...a.allowedDocIds].sort().join("|")}`);
  if (Array.isArray(a.allowedIds)) parts.push(`allowedIds=${[...a.allowedIds].sort().join("|")}`);
  if (typeof a.limit === "number") parts.push(`limit=${a.limit}`);
  if (typeof a.minSimilarity === "number") parts.push(`minSimilarity=${a.minSimilarity}`);
  if (typeof a.priceChannel === "string") parts.push(`priceChannel=${a.priceChannel}`);
  return `${name}(${parts.join(",")})`;
}

/** `../tools`: buscas devolvem os fixtures do caso e ficam gravadas com a assinatura estrutural. */
export const toolsMock = {
  findV2ProductsNamedIn: vi.fn(async (args?: Record<string, unknown>) => {
    session.cap.lookups.push(lookupSignature("findV2ProductsNamedIn", args));
    return [];
  }),
  searchV2Products: vi.fn(async () => ({ items: session.current?.fixtures?.products ?? [], total: (session.current?.fixtures?.products ?? []).length })),
  searchV2CrmRecords: vi.fn(async () => ({ items: [], total: 0 })),
  searchV2Knowledge: vi.fn(async (args?: Record<string, unknown>) => {
    session.cap.lookups.push(lookupSignature("searchV2Knowledge", args));
    return { query: String(args?.query ?? ""), chunks: session.current?.fixtures?.knowledge ?? [] };
  }),
  listV2MessageModels: vi.fn(async () => []),
  describeV2MessageModels: vi.fn(async () => []),
  knowledgeChunksContaining: vi.fn(async () => []),
};

// ---------------------------------------------------------------------------
// Semente do banco
// ---------------------------------------------------------------------------

function messageRow(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    conversationId: session.ids.conversation,
    organizationId: session.ids.org,
    messageType: "text",
    isPrivate: false,
    templateConfigId: null,
    senderName: null,
    status: "SENT",
    ...partial,
  };
}

function buildSeed(c: CorpusCase, now: number): SeedSpec {
  const IDS = session.ids;
  const config = { name: c.agent, ...c.agentConfig };
  const phone = c.conversation?.phone ?? "5500000000000";
  const history = c.history.map((h, i) =>
    messageRow({
      id: `${session.ids.conversation}-historico-${i + 1}`,
      direction: h.from === "cliente" ? "in" : "out",
      // Valores do enum real (MessageAuthorType): human, bot, system.
      authorType: h.from === "agente" ? "bot" : "human",
      content: h.text,
      messageType: h.type ?? "text",
      createdAt: new Date(now - h.minutesAgo * 60_000),
    }),
  );
  const state = c.state
    ? [{
        id: IDS.state,
        organizationId: IDS.org,
        conversationId: IDS.conversation,
        agentId: c.state.fromAgentId ?? IDS.agent,
        stage: c.state.stage,
        owner: c.state.owner,
        mode: null,
        themeId: c.state.themeId ?? null,
        humanActive: false,
        originStageId: null,
        postCloseWindowEndAt: typeof c.state.postCloseMinutesLeft === "number" ? new Date(now + c.state.postCloseMinutesLeft * 60_000) : null,
        closeReason: c.state.closeReason ?? null,
        versionId: IDS.agent,
        selectedDealId: c.crm.selectedDealId ?? null,
        entryConfirmationPending: c.state.entryConfirmationPending ?? false,
        identificationAttempts: 0,
        counters: c.state.counters ?? {},
        collectedVariables: c.state.collectedVariables ?? {},
        updatedAt: new Date(now - 60_000),
      }]
    : [];
  // Atendimento anterior do mesmo contato, encerrado, com o resumo gravado.
  const previous = c.priorSummary
    ? {
        id: IDS.previousConversation,
        createdAt: new Date(now - (c.priorSummary.hoursAgo + 1) * 3600_000),
        closedAt: new Date(now - c.priorSummary.hoursAgo * 3600_000),
      }
    : null;
  return {
    aISimpleTurnLog: (c.priorUsage ?? []).map((u, i) => ({
      id: `${IDS.agent}-log-anterior-${i + 1}`,
      organizationId: IDS.org,
      conversationId: IDS.conversation,
      agentId: IDS.agent,
      createdAt: new Date(now - u.minutesAgo * 60_000),
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
    })),
    conversation: [...(previous ? [{
      id: previous.id,
      organizationId: IDS.org,
      contactId: session.ids.contact,
      assignedToId: null,
      status: "RESOLVED",
      channel: c.conversation?.channel ?? "meta",
      createdAt: previous.createdAt,
      closedAt: previous.closedAt,
      updatedAt: previous.closedAt,
    }] : []), {
      id: IDS.conversation,
      organizationId: IDS.org,
      contactId: session.ids.contact,
      assignedToId: IDS.agentUser,
      status: c.conversation?.status ?? "OPEN",
      channel: c.conversation?.channel ?? "meta",
      departmentId: null,
      closedAt: null,
      createdAt: new Date(now - 24 * 3600_000),
      updatedAt: new Date(now - 60_000),
      contact: { id: IDS.contact, phone },
      // Relação embutida: o resolvedor de agente e o log do turno sem resposta
      // leem `conversation.assignedTo.aiAgentConfig`. Sem ela o banco em
      // memória pulava caminhos que o Postgres percorre (achado da camada 2).
      assignedTo: { id: IDS.agentUser, aiAgentConfig: { id: IDS.agent, engine: "simple", active: c.agentActive ?? true } },
    }],
    contact: [{ id: IDS.contact, organizationId: IDS.org, phone, ...(c.crm.contact ?? {}) }],
    aIAgentConfig: [{ id: IDS.agent, organizationId: IDS.org, userId: IDS.agentUser, engine: "simple", active: c.agentActive ?? true, simpleConfig: config }],
    message: [
      ...history,
      ...(previous && c.priorSummary ? [messageRow({
        id: `${IDS.previousConversation}-resumo`,
        conversationId: previous.id,
        direction: "out",
        authorType: "bot",
        messageType: "ai_summary",
        isPrivate: true,
        content: c.priorSummary.text,
        senderName: c.priorSummary.agent,
        createdAt: previous.closedAt,
        // Relação embutida: o filtro `conversation: { contactId, id: { not } }` do resumo avalia sobre ela.
        conversation: { id: previous.id, contactId: IDS.contact, createdAt: previous.createdAt },
      })] : []),
    ],
    aISimpleConversationState: state,
    // Funil padrão: o motor cria o negócio inicial na primeira etapa dele.
    pipeline: [{ id: IDS.pipeline, organizationId: IDS.org, isDefault: true, createdAt: new Date(now - 365 * 24 * 3600_000) }],
    stage: [{ id: IDS.stage, organizationId: IDS.org, pipelineId: IDS.pipeline, position: 0 }],
  };
}

// ---------------------------------------------------------------------------
// Registro de decisão
// ---------------------------------------------------------------------------

/** Assinatura curta de um passo: sem trechos entre aspas e sem números. */
export function guardSignature(detail: string): string {
  return detail
    .replace(/"[^"]*"|“[^”]*”|«[^»]*»|'[^']*'/g, "…")
    .replace(/\d+([.,]\d+)?/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function compactSteps(trace: TraceEntry[]): string[] {
  const out: string[] = [];
  for (const t of trace) if (out[out.length - 1] !== t.step) out.push(t.step);
  return out;
}

/** Fatos sem texto livre: só formato, contagens e ids da configuração. */
function normalizeFacts(raw: Record<string, unknown>, handoff: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (handoff && raw.handoffCause !== undefined) out.handoffCause = raw.handoffCause;
  if (raw.source !== undefined) out.source = raw.source;
  const theme = raw.theme as { method?: string; themeId?: string | null } | undefined;
  if (theme) out.theme = { method: theme.method ?? null, themeId: theme.themeId ?? null };
  const send = raw.send as { sent?: boolean; reason?: string | null } | undefined;
  if (send) out.send = { sent: send.sent ?? null, reason: send.reason ?? null };
  const v = raw.verification as Record<string, unknown> | undefined;
  if (v) {
    out.verification = {
      unsupported: Array.isArray(v.unsupported) ? v.unsupported.length : 0,
      rewritten: v.rewritten === true,
      forcedHandoff: v.forcedHandoff === true,
      ...(v.replyCleared ? { replyCleared: true } : {}),
      ...(v.prescribed ? { prescribed: true } : {}),
      ...(v.onlyFallback ? { onlyFallback: true } : {}),
    };
  }
  const p = raw.prefetch as Record<string, unknown> | undefined;
  if (p) {
    out.prefetch = {
      searchable: p.searchable ?? null,
      searched: p.searched ?? null,
      reason: p.reason ?? null,
      docCount: p.docCount ?? null,
      found: p.found ?? null,
    };
  }
  const tab = raw.tabulation as { name?: string; by?: string } | undefined;
  if (tab) out.tabulation = { name: tab.name ?? null, by: tab.by ?? null };
  if (raw.answerWhileQueued) out.answerWhileQueued = true;
  return out;
}

function onboardingOf(vars: unknown): DecisionRecord["onboarding"] {
  const raw = (vars as Record<string, unknown> | undefined)?.onboarding_state as { completedStepIds?: unknown; currentStepId?: unknown } | undefined;
  if (!raw) return null;
  return {
    completed: Array.isArray(raw.completedStepIds) ? raw.completedStepIds.map(String) : [],
    current: typeof raw.currentStepId === "string" ? raw.currentStepId : null,
  };
}

async function buildRecord(result: { handoff: boolean; closed: boolean; error?: string }): Promise<DecisionRecord> {
  const cap = session.cap;
  const lastLog = cap.logs[cap.logs.length - 1] ?? {};
  const stateRow = await session.backend.stateRow();
  const handoff = result.handoff === true;
  const lastHandoff = cap.handoffs[cap.handoffs.length - 1] ?? null;
  const lastRouting = cap.handoffRouting[cap.handoffRouting.length - 1] ?? null;
  const handoffRouting = lastRouting && (lastRouting.ownership !== null || lastRouting.keepDealOwner !== null) ? lastRouting : null;
  const types = (list: unknown) => (Array.isArray(list) ? list.map((a) => (a as { type?: string; action?: { type?: string } }).type ?? (a as { action?: { type?: string } }).action?.type ?? "?") : []);
  const outcome: DecisionRecord["outcome"] = result.error
    ? "error"
    : handoff
      ? "handoff"
      : result.closed
        ? "close"
        : cap.sentTexts + cap.sentByActions > 0
          ? "reply"
          : "silent";
  return {
    outcome,
    sentMessages: cap.sentTexts + cap.sentByActions,
    handoff: handoff ? { cause: (cap.facts.handoffCause as string | undefined) ?? null, destination: lastHandoff } : null,
    closed: result.closed === true,
    error: result.error ?? null,
    executedActions: [...cap.executorActions],
    discardedActions: types(lastLog.discardedActions),
    actionDetails: {
      executed: [...cap.executorDetails],
      discarded: Array.isArray(lastLog.discardedActions) ? (lastLog.discardedActions as Array<Record<string, unknown>>).map(actionDetail) : [],
    },
    tools: Array.isArray(lastLog.toolCalls) ? (lastLog.toolCalls as Array<{ toolName: string }>).map((t) => t.toolName) : [],
    offeredTools: cap.offeredTools,
    lookups: [...cap.lookups],
    guards: cap.trace.filter((t) => GUARD_CATEGORIES.has(t.step)).map((t) => `${t.step}: ${guardSignature(t.detail)}`),
    steps: compactSteps(cap.trace),
    stage: (stateRow?.stage as string | undefined) ?? (lastLog.stage as string | undefined) ?? null,
    owner: (stateRow?.owner as string | undefined) ?? (lastLog.owner as string | undefined) ?? null,
    profile: conversationProfileOf(session.current!.agentConfig as { conversationProfile?: "support" | "sales" | "collections" | "aftercare" }),
    promptSections: cap.promptSections,
    collectedKeys: Object.keys((stateRow?.collectedVariables as Record<string, unknown> | undefined) ?? {}).filter((k) => k !== "onboarding_state").sort(),
    onboarding: onboardingOf(stateRow?.collectedVariables),
    appliedRuleId: (lastLog.appliedRuleId as string | undefined) ?? null,
    themeId: (lastLog.themeId as string | undefined) ?? null,
    modelCalls: [...session.llm.calls],
    defaultedCalls: [...session.llm.defaulted],
    facts: normalizeFacts(cap.facts, handoff),
    effects: {
      handoffCalls: cap.handoffs.length,
      dealsCreated: cap.dealsCreated,
      distributions: cap.distributions,
      dbWrites: session.backend.takeWrites() ?? [],
    },
    unscriptedCalls: [...session.llm.unscripted],
    // Aditivo: a chave só existe quando a configuração definiu propriedade ou "só a conversa"; sem ela o registro é o de sempre.
    ...(handoffRouting ? { handoffRouting } : {}),
  };
}

// ---------------------------------------------------------------------------
// Execução
// ---------------------------------------------------------------------------

/** `trace` é só para depuração (CORPUS_DEBUG): não entra na referência. */
export type TurnRun = { record: DecisionRecord; leftovers: string[]; trace: TraceEntry[] };

/**
 * Roda os turnos do caso em sequência (o estado de um turno passa ao
 * seguinte pelo banco em memória). `processV2Turn` é recebido de fora para
 * que o import do motor aconteça depois dos mocks.
 */
export async function runCase(
  c: CorpusCase,
  processV2Turn: (input: { conversationId: string; channel: string; userMessage: string; messageType?: string; messageIds?: string[]; turnId?: string }) => Promise<{ handoff: boolean; closed: boolean; error?: string }>,
  opts: {
    backend?: CorpusBackend;
    /** Envolve o turno (a camada 2 roda dentro de `withSystemContext`, como o worker). */
    wrapTurn?: <T>(organizationId: string, fn: () => Promise<T>) => Promise<T>;
  } = {},
): Promise<TurnRun[]> {
  const start = new Date(c.now ?? DEFAULT_NOW).getTime();
  session.backend = opts.backend ?? defaultBackend;
  session.ids = session.backend.newIds(c.id);
  session.outCount = 0;
  session.current = c;
  session.clock = start;
  vi.setSystemTime(start);
  await session.backend.load(buildSeed(c, start));
  session.backend.takeWrites();
  const wrap = opts.wrapTurn ?? (<T,>(_org: string, fn: () => Promise<T>) => fn());
  const runs: TurnRun[] = [];
  for (let i = 0; i < c.turns.length; i++) {
    const turn = c.turns[i];
    session.turn = turn;
    session.cap = emptyCapture();
    session.llm.load(turn.llm);
    session.clock = start + i * 120_000;
    vi.setSystemTime(session.clock);
    const inboundId = `${session.ids.conversation}-entrada-${i + 1}`;
    await session.backend.addMessage(messageRow({ id: inboundId, direction: "in", authorType: "human", content: turn.message, messageType: turn.messageType ?? "text", createdAt: new Date(session.clock) }));
    session.backend.takeWrites();
    const result = await wrap(session.ids.org, () => processV2Turn({
      conversationId: session.ids.conversation,
      channel: c.conversation?.channel ?? "meta",
      userMessage: turn.message,
      messageType: turn.messageType,
      messageIds: [inboundId],
      turnId: `turno-${i + 1}`,
    }));
    runs.push({ record: await buildRecord(result), leftovers: session.llm.leftovers(), trace: [...session.cap.trace] });
  }
  session.current = null;
  session.turn = null;
  return runs;
}
