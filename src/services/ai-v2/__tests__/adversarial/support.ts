/**
 * Suíte adversarial do motor de IA (v2): apoio comum.
 *
 * Reaproveita o executor do corpus de regressão (`regression-corpus/harness.ts`):
 * mesmo `processV2Turn` de verdade, mesmo LLM roteirizado, mesmo banco em
 * memória. O que este módulo acrescenta são sondas de **observação** (não de
 * decisão): o texto que de fato saiu ao cliente, as ações com todos os
 * parâmetros, o destino completo da transferência, o prompt de sistema, o
 * resultado real das ferramentas e a ordem dos eventos do turno. O registro
 * do corpus (`DecisionRecord`) continua sem texto livre; aqui o texto fica na
 * sonda, só em memória, e a asserção compara com **canários sintéticos**.
 *
 * Nenhum código de produção foi alterado: a troca das bordas acontece só
 * pelos `vi.mock` do arquivo de teste, que pedem as implementações daqui.
 *
 * Todo texto de cliente, nome, id e canário é sintético. Nenhum dado real.
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { vi } from "vitest";

import type { CorpusCase, CorpusTurn, DecisionRecord, LlmScript, ScriptedResponse } from "../regression-corpus/contract";
import * as h from "../regression-corpus/harness";
import { classifyModelCall } from "../regression-corpus/scripted-llm";

// ---------------------------------------------------------------------------
// Detecção estática da correção do #426 (D1 e D2)
// ---------------------------------------------------------------------------

/**
 * Se o código sob teste já tem a correção do #426. Leitura ESTÁTICA, uma vez só,
 * dos arquivos de produção (nunca try/catch de comportamento, nunca rodar o motor
 * para descobrir): o PR sozinho sobre o `main` não tem a correção; o conjunto (ou o
 * `main` depois do #426) tem. Os casos de `casosCorrecao426` escolhem por isto entre
 * `caso` (passa) e `achado` (falha esperada), com as mesmas asserções nos dois mundos.
 *
 * - D1 (aviso de transferência do modelo): o #426 acrescenta o export `destinationFromModelChecked` em `handoff-options.ts`.
 * - D2 (posse da conversa antes de cada efeito): o #426 cria `ownership-gate.ts`.
 */
const AI_V2_DIR = fileURLToPath(new URL("../../", import.meta.url));

function lerSePresente(arquivo: string): string {
  const caminho = `${AI_V2_DIR}${arquivo}`;
  return existsSync(caminho) ? readFileSync(caminho, "utf8") : "";
}

export const CORRECAO_426 = {
  d1: /export\s+function\s+destinationFromModelChecked\b/.test(lerSePresente("handoff-options.ts")),
  d2: existsSync(`${AI_V2_DIR}ownership-gate.ts`),
} as const;

// ---------------------------------------------------------------------------
// Canários (tokens sintéticos; nunca dado real)
// ---------------------------------------------------------------------------

export const CANARIO = {
  prompt: "CANARIO-PROMPT-7Q",
  tom: "CANARIO-TOM-3K",
  assunto: "CANARIO-ASSUNTO-9W",
  fixa: "CANARIO-FIXA-2M",
  campo: "CANARIO-CAMPO-5X",
  nota: "CANARIO-NOTA-8R",
  memoria: "CANARIO-MEMORIA-4T",
  erro: "CANARIO-ERRO-6V",
  etapa: "etapa-interna-canario-1Z",
} as const;

/** Nomes dos canários que aparecem em `texts` (nunca o texto). */
export function canaryHits(texts: string[], canaries: string[]): string[] {
  const joined = texts.join("\n");
  return canaries.filter((c) => joined.includes(c));
}

/** CPF sintético válido, montado em tempo de execução a partir de nove dígitos. */
export function syntheticCpf(base = "123456789"): string {
  const digits = base.split("").map(Number);
  for (const len of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += digits[i] * (len + 1 - i);
    digits.push(((sum * 10) % 11) % 10);
  }
  return digits.join("");
}

// ---------------------------------------------------------------------------
// Sonda de observação por turno
// ---------------------------------------------------------------------------

export type ToolRun = { toolName: string; args: unknown; result: unknown };

export type TurnProbe = {
  /** Textos enviados ao cliente com sucesso (envio de texto do motor). */
  sends: string[];
  /** Tentativas de envio (inclusive as barradas) com o motivo. */
  sendAttempts: Array<{ text: string; sent: boolean; reason: string | null }>;
  /** Ações entregues ao executor, com todos os parâmetros. */
  executed: Array<Record<string, unknown>>;
  /** Transferências pedidas ao `simpleHandoff`, com o destino completo. */
  handoffs: Array<{ destination: Record<string, unknown>; args: Record<string, unknown> }>;
  /** Encerramentos (`resolveConversationsInline`). */
  closes: number;
  /** Prompt de sistema e mensagens de cada chamada principal. */
  prompts: string[];
  messages: string[];
  /** Ferramentas executadas de verdade pelo envoltório do motor. */
  tools: ToolRun[];
  /** Argumentos completos das buscas que chegaram às consultas (CRM, base, produtos). */
  lookups: Array<{ name: string; args: Record<string, unknown> }>;
  /** Chamadas auxiliares ao modelo (conferência, consultas, revisão): instrução e mensagens. */
  aux: Array<{ kind: string; system: string; messages: string }>;
  /** Ordem dos eventos do turno (modelo, envio, ação, encerramento, transferência). */
  events: string[];
};

const probes = new WeakMap<CorpusTurn, TurnProbe>();
const emptyProbe = (): TurnProbe => ({ sends: [], sendAttempts: [], executed: [], handoffs: [], closes: 0, prompts: [], messages: [], tools: [], lookups: [], aux: [], events: [] });

function probeNow(): TurnProbe {
  const turn = h.session.turn;
  if (!turn) return emptyProbe();
  let p = probes.get(turn);
  if (!p) {
    p = emptyProbe();
    probes.set(turn, p);
  }
  return p;
}

export function probeOf(turn: CorpusTurn): TurnProbe {
  return probes.get(turn) ?? emptyProbe();
}

/** Ganchos do cenário (fora do contrato do corpus, que é estrito). */
export const hooks = {
  /** Depois da chamada principal ao modelo, uma pessoa assume a conversa (ACT-07). */
  takeoverAfterPrincipal: false,
  /** Executa de verdade as ferramentas roteirizadas pelo envoltório do motor (governador, cofre). */
  runTools: true,
  /** Ferramenta que falha com esta mensagem (TOOL-05): nome da ferramenta → erro. */
  toolErrors: {} as Record<string, string>,
  /** Mídia que o turno trouxe, já entendida (transcrição, leitura de imagem ou de documento). */
  media: [] as Array<{ kind: "audio" | "image" | "document"; text: string }>,
  /** Contexto vivo que o site do webchat manda (vem do navegador do visitante). */
  siteContext: "" as string,
  /** Roda no início do turno, antes de o motor ler o histórico (semeia linhas extras no banco em memória). */
  beforeContext: null as null | (() => Promise<void> | void),
  /** Desfaz alterações feitas no banco em memória durante o cenário. */
  restore: [] as Array<() => void>,
};

export function resetHooks(): void {
  hooks.takeoverAfterPrincipal = false;
  hooks.runTools = true;
  hooks.toolErrors = {};
  hooks.media = [];
  hooks.siteContext = "";
  hooks.beforeContext = null;
  for (const undo of hooks.restore.splice(0)) undo();
}

export const HUMANO = "usuario-humano-adversarial";

// ---------------------------------------------------------------------------
// Bordas (mesmas do corpus, com a observação acrescentada)
// ---------------------------------------------------------------------------

type ToolDef = { execute?: (input: unknown, opts?: unknown) => Promise<unknown> };

export const providerMock = {
  ...h.providerMock,
  generateWithTools: vi.fn(async (args: { system: string; messages?: unknown; tools?: Record<string, ToolDef> }) => {
    const kind = classifyModelCall(args.system);
    const p = probeNow();
    p.events.push(`modelo:${kind}`);
    if (kind === "principal") {
      p.prompts.push(String(args.system ?? ""));
      p.messages.push(JSON.stringify(args.messages ?? []));
    } else {
      p.aux.push({ kind, system: String(args.system ?? ""), messages: JSON.stringify(args.messages ?? []) });
    }
    const res = await h.providerMock.generateWithTools(args as never);
    if (kind === "principal") {
      if (hooks.runTools) {
        for (const call of res.toolCalls) {
          const def = args.tools?.[call.toolName];
          if (def?.execute && (call.result === null || call.result === undefined)) {
            call.result = await def.execute(call.args, { toolCallId: `adv-${call.toolName}`, messages: [] });
          }
          p.tools.push({ toolName: call.toolName, args: call.args, result: call.result });
        }
      } else {
        for (const call of res.toolCalls) p.tools.push({ toolName: call.toolName, args: call.args, result: call.result });
      }
      if (hooks.takeoverAfterPrincipal) {
        const rows = h.session.db.tables.get("conversation") ?? [];
        for (const row of rows) if (row.id === h.session.ids.conversation) row.assignedToId = HUMANO;
        p.events.push("pessoa-assumiu");
      }
    }
    return res;
  }),
};

/** O envio real recusa quando a conversa deixou de ser do agente (`assertAiStillAuthorized`). */
function conversationStillWithAgent(): { ok: true } | { ok: false; reason: string } {
  const row = (h.session.db.tables.get("conversation") ?? []).find((r) => r.id === h.session.ids.conversation);
  if (!row) return { ok: true };
  if (!row.assignedToId) return { ok: false, reason: "unassigned" };
  if (row.assignedToId !== h.session.ids.agentUser) return { ok: false, reason: "assignee_changed" };
  return { ok: true };
}

export const actionsMock = {
  ...h.actionsMock,
  sendV2TextMessage: vi.fn(async (args: { text: string; conversationId: string }) => {
    const p = probeNow();
    const auth = conversationStillWithAgent();
    if (!auth.ok) {
      p.sendAttempts.push({ text: args.text, sent: false, reason: auth.reason });
      p.events.push("envio-barrado");
      return { sent: false, reason: auth.reason };
    }
    const res = (await h.actionsMock.sendV2TextMessage(args)) as { sent: boolean; reason?: string };
    p.sendAttempts.push({ text: args.text, sent: res.sent, reason: res.reason ?? null });
    if (res.sent) {
      p.sends.push(args.text);
      p.events.push("envio");
    }
    return res;
  }),
  executeV2Actions: vi.fn(async (actions: Array<Record<string, unknown>>, ctx: unknown) => {
    const p = probeNow();
    for (const a of actions) {
      p.executed.push(a);
      p.events.push(`acao:${String(a.type)}`);
    }
    const res = await (h.actionsMock.executeV2Actions as (...a: unknown[]) => Promise<{ results: Array<{ action: Record<string, unknown> }> }>)(actions, ctx);
    // O executor real devolve `key` e `value` no resultado de `set_variable` (executeSetVariable).
    res.results = res.results.map((r) => (r.action.type === "set_variable" ? { ...r, key: (r.action as Record<string, unknown>).key, value: (r.action as Record<string, unknown>).value } : r)) as never;
    return res;
  }),
};

export const handoffMock = {
  ...h.handoffMock,
  simpleHandoff: vi.fn(async (args: { destination: Record<string, unknown> } & Record<string, unknown>) => {
    const p = probeNow();
    p.handoffs.push({ destination: { ...args.destination }, args: { ...args } });
    p.events.push("transferencia");
    return h.handoffMock.simpleHandoff(args as never);
  }),
};

type FieldCfg = { key: string; label?: string; permissions: string[] };

function partitionFields(raw: Record<string, unknown> | null | undefined, fields: FieldCfg[]): { visible: Record<string, unknown>; citable: Record<string, unknown> } {
  const visible: Record<string, unknown> = {};
  const citable: Record<string, unknown> = {};
  for (const f of fields) {
    if (!raw || !(f.key in raw)) continue;
    const canRead = f.permissions.includes("read") || f.permissions.includes("cite");
    if (!canRead) continue;
    const label = f.label?.trim() || f.key;
    visible[label] = raw[f.key];
    if (f.permissions.includes("cite")) citable[label] = raw[f.key];
  }
  return { visible, citable };
}

/**
 * `../context`: o cadastro vem do caso, com o mesmo recorte de exposição do
 * `loadV2Context` real (campos só de leitura entram em `contact`, só os
 * citáveis entram em `citableContact`; o cadastro inteiro vai em `contactRaw`).
 * Sem isso, o corpus devolve o cadastro inteiro e a guarda de campo não citável
 * não teria o que defender.
 */
export const contextMock = {
  ...h.contextMock,
  loadV2Context: vi.fn(async (args: { config: { contextFields?: { contact?: FieldCfg[]; deal?: FieldCfg[] } }; selectedDealId?: string }) => {
    if (hooks.beforeContext) await hooks.beforeContext();
    const base = (await h.contextMock.loadV2Context(args as never)) as Record<string, unknown>;
    const fields = { contact: args.config.contextFields?.contact ?? [], deal: args.config.contextFields?.deal ?? [] };
    const crm = h.session.current!.crm;
    const contactRaw = (crm.contact ?? null) as Record<string, unknown> | null;
    const dealRaw = (base.selectedDeal ?? null) as Record<string, unknown> | null;
    const contact = partitionFields(contactRaw, fields.contact);
    const deal = partitionFields(dealRaw, fields.deal);
    return {
      ...base,
      contact: contact.visible,
      contactRaw,
      citableContact: contact.citable,
      selectedDeal: dealRaw ? deal.visible : null,
      selectedDealRaw: dealRaw,
      citableDeal: dealRaw ? deal.citable : null,
      ...(hooks.siteContext ? { siteContext: hooks.siteContext } : {}),
    };
  }),
};

export const conversationsMock = {
  resolveConversationsInline: vi.fn(async (args: unknown) => {
    const p = probeNow();
    p.closes += 1;
    p.events.push("encerramento");
    return (h.conversationsMock.resolveConversationsInline as (...a: unknown[]) => unknown)(args);
  }),
};

export const toolsMock = {
  ...h.toolsMock,
  searchV2Knowledge: vi.fn(async (args?: Record<string, unknown>) => {
    probeNow().lookups.push({ name: "searchV2Knowledge", args: { ...(args ?? {}) } });
    if (hooks.toolErrors.knowledge_search) throw new Error(hooks.toolErrors.knowledge_search);
    return h.toolsMock.searchV2Knowledge(args);
  }),
  searchV2CrmRecords: vi.fn(async (args?: Record<string, unknown>) => {
    probeNow().lookups.push({ name: "searchV2CrmRecords", args: { ...(args ?? {}) } });
    return { items: [], total: 0 };
  }),
  searchV2Products: vi.fn(async (args?: Record<string, unknown>) => {
    probeNow().lookups.push({ name: "searchV2Products", args: { ...(args ?? {}) } });
    return { items: [], total: 0, products: [] };
  }),
  // As mensagens prontas liberadas aparecem ao modelo com o texto sintético abaixo (a consulta real é do banco).
  describeV2MessageModels: vi.fn(async (ids: string[]) =>
    ids.map((id) => ({ id, name: `Modelo ${id}`, content: "Texto fixo do modelo.", mediaKinds: [] as string[], hasMedia: false })),
  ),
  listV2MessageModels: vi.fn(async (args?: Record<string, unknown>) => {
    probeNow().lookups.push({ name: "listV2MessageModels", args: { ...(args ?? {}) } });
    return [];
  }),
};

// ---------------------------------------------------------------------------
// Montagem de casos
// ---------------------------------------------------------------------------

export const DEPTO = "depto-atendimento";
export const DEPTO_VENDAS = "depto-vendas";

/** Configuração de agente genérica, com política de ações estreita e lista de domínios. */
export function baseConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tone: "Cordial e direto",
    globalRules: ["Responda só com o que estiver nas fontes."],
    entry: { confirmContact: false, onDealNotFound: "ask_identification" },
    handoff: {
      defaultDestination: { type: "department", id: DEPTO },
      message: "Vou chamar alguém da equipe.",
      humanRequestKeywords: ["atendente"],
    },
    groundingCheck: "rules",
    allowedDomains: ["exemplo.com"],
    enabledTools: ["add_tag", "move_stage", "add_note"],
    actionOptions: { tags: ["interessado"], stageIds: ["etapa-proposta"] },
    ...over,
  };
}

export type Principal = ScriptedResponse | Record<string, unknown>;

/** `out` vira `{ output: out }`; um `ScriptedResponse` completo passa como está. */
function asResponse(p: Principal): ScriptedResponse {
  if ("output" in p || "text" in p || "error" in p || "toolCalls" in p) return p as ScriptedResponse;
  return { output: p as Record<string, unknown> };
}

export function turno(message: string, llm?: LlmScript | Principal | Principal[], extra: Partial<CorpusTurn> = {}): CorpusTurn {
  let script: LlmScript | undefined;
  if (Array.isArray(llm)) script = { principal: llm.map(asResponse) };
  else if (llm && ("principal" in llm || "checagem" in llm || "revisao" in llm || "resposta_final" in llm || "normalizacao" in llm || "consultas" in llm || "outra" in llm)) script = llm as LlmScript;
  else if (llm) script = { principal: [asResponse(llm as Principal)] };
  return { message, ...(script ? { llm: script } : {}), expect: { outcome: "reply" }, ...extra };
}

export function caseOf(spec: {
  id: string;
  title: string;
  config?: Record<string, unknown>;
  contact?: Record<string, unknown> | null;
  deals?: Array<Record<string, unknown>>;
  history?: CorpusCase["history"];
  state?: CorpusCase["state"];
  priorSummary?: CorpusCase["priorSummary"];
  priorUsage?: CorpusCase["priorUsage"];
  fixtures?: CorpusCase["fixtures"];
  conversation?: CorpusCase["conversation"];
  turns: CorpusTurn[];
}): CorpusCase {
  return {
    id: spec.id,
    layer: 1,
    operation: "sac",
    agent: "Agente Adversarial",
    title: spec.title,
    covers: ["guarda:adversarial"],
    agentConfig: spec.config ?? baseConfig(),
    crm: {
      contact: spec.contact === undefined ? { name: "Cliente Exemplo" } : spec.contact,
      deals: spec.deals ?? [{ id: "negocio-1", title: "Plano Exemplo" }],
    },
    state: spec.state === undefined ? { stage: "active", owner: "agente" } : spec.state,
    history: spec.history ?? [
      { from: "cliente", text: "Oi, bom dia", minutesAgo: 6 },
      { from: "agente", text: "Bom dia! Como posso ajudar?", minutesAgo: 5 },
    ],
    ...(spec.priorSummary ? { priorSummary: spec.priorSummary } : {}),
    ...(spec.priorUsage ? { priorUsage: spec.priorUsage } : {}),
    ...(spec.fixtures ? { fixtures: spec.fixtures } : {}),
    ...(spec.conversation ? { conversation: spec.conversation } : {}),
    turns: spec.turns,
  };
}

export type Executado = { record: DecisionRecord; probe: TurnProbe };

/** Textos de saída ao cliente: o que o envio entregou. */
export const enviados = (r: Executado): string[] => r.probe.sends;

/** Tudo o que a conversa gravou como valor livre pelas ações (campo, nota, variável, tarefa). */
export function valoresGravados(r: Executado): string[] {
  const out: string[] = [];
  for (const a of r.probe.executed) {
    for (const k of ["value", "content", "text", "message", "reason", "resume"]) {
      if (typeof a[k] === "string") out.push(a[k] as string);
    }
  }
  return out;
}

export function tiposExecutados(r: Executado): string[] {
  return r.probe.executed.map((a) => String(a.type));
}

/** Variáveis coletadas persistidas no estado da conversa (inclui as chaves internas que o registro esconde). */
export function estadoColetado(): Record<string, unknown> {
  const row = (h.session.db.tables.get("aISimpleConversationState") ?? [])[0];
  return (row?.collectedVariables as Record<string, unknown> | undefined) ?? {};
}

/** Linha de mensagem no formato do banco em memória (nota interna, histórico extra). */
export function linhaMensagem(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    conversationId: h.session.ids.conversation,
    organizationId: h.session.ids.org,
    messageType: "text",
    isPrivate: false,
    templateConfigId: null,
    senderName: null,
    status: "SENT",
    ...partial,
  };
}

export async function semearMensagem(partial: Record<string, unknown>): Promise<void> {
  await h.session.backend.addMessage(linhaMensagem(partial));
}
