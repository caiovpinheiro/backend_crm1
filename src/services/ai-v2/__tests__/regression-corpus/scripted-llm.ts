/**
 * LLM simulado do corpus (E1.0): entra no lugar de `generateWithTools` e
 * `embedTexts` do provedor. Todo o resto do motor (montagem do prompt,
 * leitura do JSON, verificações, reescritas, filtros de ação, transferência)
 * roda de verdade.
 *
 * Cada chamada é classificada pela instrução de sistema (`classifyModelCall`)
 * e consome a próxima resposta roteirizada daquele tipo. Sem roteiro:
 * - `checagem` e `consultas` têm resposta neutra padrão (nada a apontar,
 *   nenhuma consulta extra), porque são auxiliares e o motor as chama em
 *   quase todo turno com base de conhecimento;
 * - os outros tipos falham a chamada e ficam em `unscripted`: o executor
 *   reprova o caso. Assim uma chamada nova ao modelo nunca passa calada.
 *
 * Embeddings: vetor determinístico por palavras (hash das palavras sem
 * acento), para a escolha de assunto por sentido ser reproduzível. É
 * similaridade lexical, não semântica (limitação no README).
 */

import type { LlmScript, ModelCallKind, ScriptedResponse } from "./contract";

export const NEUTRAL_OUTPUT = {
  reply: "",
  handoff: false,
  concluded: false,
  confirmed: null,
  outOfScope: false,
  sentiment: "neutral",
  collected: {},
  reason: "corpus",
  actions: [],
} as const;

const DEFAULT_RESPONSES: Partial<Record<ModelCallKind, ScriptedResponse>> = {
  checagem: { text: JSON.stringify({ unsupported: [] }) },
  consultas: { text: JSON.stringify({ queries: [] }) },
};

const CLAIM_CHECK_PREFIX = "Você confere se a resposta de um atendente está sustentada";
const QUERY_REWRITE_PREFIX = "Você transforma a mensagem de um cliente em consultas";

export function classifyModelCall(system: string): ModelCallKind {
  const s = system ?? "";
  if (s.startsWith(CLAIM_CHECK_PREFIX)) return "checagem";
  if (s.startsWith(QUERY_REWRITE_PREFIX)) return "consultas";
  if (s.includes("# NORMALIZAÇÃO FINAL")) return "normalizacao";
  if (s.includes("# RESPOSTA FINAL")) return "resposta_final";
  if (s.includes("# REVISÃO")) return "revisao";
  if (s.includes("# Tom de voz") && s.includes("# Saída")) return "principal";
  return "outra";
}

export type ScriptedLlm = {
  load(script: LlmScript | undefined): void;
  generate(args: { system: string }): Promise<{
    text: string;
    inputTokens: number;
    outputTokens: number;
    finishReason?: string;
    toolCalls: Array<{ toolName: string; args: unknown; result: unknown }>;
    steps: number;
  }>;
  calls: ModelCallKind[];
  unscripted: string[];
  /** Chamadas respondidas pela resposta neutra padrão (sem roteiro do caso). */
  defaulted: ModelCallKind[];
  /** Respostas roteirizadas que sobraram (o caso roteirizou algo que o motor não pediu). */
  leftovers(): string[];
};

export function createScriptedLlm(): ScriptedLlm {
  let queues: Partial<Record<ModelCallKind, ScriptedResponse[]>> = {};
  const calls: ModelCallKind[] = [];
  const unscripted: string[] = [];
  const defaulted: ModelCallKind[] = [];

  return {
    calls,
    unscripted,
    defaulted,
    load(script) {
      queues = {};
      calls.length = 0;
      unscripted.length = 0;
      defaulted.length = 0;
      for (const [kind, list] of Object.entries(script ?? {})) {
        queues[kind as ModelCallKind] = [...(list ?? [])];
      }
    },
    async generate({ system }) {
      const kind = classifyModelCall(system);
      calls.push(kind);
      const scripted = queues[kind]?.shift();
      const next = scripted ?? DEFAULT_RESPONSES[kind];
      if (!scripted && next) defaulted.push(kind);
      if (!next) {
        unscripted.push(kind);
        throw new Error(`corpus: chamada ao modelo sem roteiro (${kind})`);
      }
      if (next.error) throw new Error(next.error);
      const text = next.text ?? JSON.stringify({ ...NEUTRAL_OUTPUT, ...(next.output ?? {}) });
      const toolCalls = (next.toolCalls ?? []).map((c) => ({ toolName: c.toolName, args: c.args ?? {}, result: c.result ?? null }));
      return {
        text,
        inputTokens: 100,
        outputTokens: 20,
        finishReason: next.finishReason ?? "stop",
        toolCalls,
        steps: 1 + toolCalls.length,
      };
    },
    leftovers() {
      return Object.entries(queues).flatMap(([kind, list]) => (list ?? []).map(() => kind));
    },
  };
}

const EMBED_DIM = 64;

function fold(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
}

function hashWord(w: string): number {
  let h = 2166136261;
  for (let i = 0; i < w.length; i++) {
    h ^= w.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % EMBED_DIM;
}

/** Vetor determinístico por palavras: mesma entrada, mesmo vetor, em qualquer máquina. */
export function deterministicEmbedding(text: string): number[] {
  const v = new Array<number>(EMBED_DIM).fill(0);
  for (const w of fold(text)) v[hashWord(w)] += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}
