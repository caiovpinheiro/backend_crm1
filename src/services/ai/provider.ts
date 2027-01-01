/**
 * Fachada sobre o Vercel AI SDK.
 *
 * Isola a escolha do provider/modelo do resto do sistema: o runner
 * só chama `getModel(name)` e usa as funções `generateWithTools`
 * e `embedTexts` daqui. Se no futuro quisermos trocar para Anthropic,
 * Groq, Gemini etc., só este arquivo muda.
 */

import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { v2ModelCaps } from "@/lib/ai-v2/models";
import {
  embedMany,
  experimental_transcribe as transcribe,
  generateText,
  stepCountIs,
  wrapLanguageModel,
  type LanguageModel,
  type ModelMessage,
  type SystemModelMessage,
  type ToolSet,
} from "ai";

import { callLlmWithRetry } from "@/services/ai/llm-retry";
import { SYSTEM_CACHE_BREAK, stripSystemCacheBreak } from "@/services/ai/prompt-cache";

export { SYSTEM_CACHE_BREAK, stripSystemCacheBreak };

/**
 * Chave OpenAI: **sempre por agente** (`AIAgentConfig.openaiApiKeyEnc`).
 * CRM multi-tenant — não há chave global, nem fallback pra `.env`. Quem
 * chama (runner / retrieval / indexação) resolve a chave do agente e
 * passa aqui. Sem chave → erro claro, o agente não roda.
 */
const NO_KEY_MSG =
  "Este agente não tem chave OpenAI configurada. Cadastre a chave na tela do agente.";

// Clientes cacheados por chave (poucas chaves distintas por processo).
const clientByKey = new Map<string, ReturnType<typeof createOpenAI>>();

function getOpenAI(apiKey: string | null | undefined) {
  const key = apiKey?.trim();
  if (!key) throw new Error(NO_KEY_MSG);
  const cached = clientByKey.get(key);
  if (cached) return cached;
  const client = createOpenAI({ apiKey: key });
  clientByKey.set(key, client);
  return client;
}

/** Invalida os clientes cacheados — chamar quando uma chave muda na UI. */
export function resetAIProviderCache(): void {
  clientByKey.clear();
}

const anthropicByKey = new Map<string, ReturnType<typeof createAnthropic>>();

/**
 * Modelo pelo id: `claude-*` vai para a Anthropic (a chave passada tem de
 * ser a Anthropic do agente); o resto, para a OpenAI.
 */
export function getModel(
  modelName: string,
  apiKey: string | null | undefined,
): LanguageModel {
  if (modelName.startsWith("claude-")) {
    const key = (apiKey ?? "").trim();
    if (!key) throw new Error("NO_ANTHROPIC_KEY");
    let client = anthropicByKey.get(key);
    if (!client) {
      client = createAnthropic({ apiKey: key });
      anthropicByKey.set(key, client);
    }
    return client(modelName);
  }
  return getOpenAI(apiKey)(modelName);
}

/** Folga no limite de tokens para o raciocínio dos modelos que pensam antes. */
const REASONING_HEADROOM = 4000;

/**
 * O que cada modelo aceita: modelos que raciocinam recusam temperatura e
 * gastam tokens pensando (sem folga, a resposta saía vazia); Claude não tem
 * modo JSON sem esquema (o prompt já exige JSON e quem chama extrai).
 */
function modelCallOptions(modelName: string, args: { temperature?: number; maxOutputTokens?: number; jsonMode?: boolean; reasoningEffort?: GenerateArgs["reasoningEffort"] }) {
  const info = v2ModelCaps(modelName);
  const isClaude = modelName.startsWith("claude-");
  const reasoning = info?.reasoning ?? false;
  const temperature = info && !info.temperature ? undefined : (args.temperature ?? 0.7);
  const maxOutputTokens = reasoning && args.maxOutputTokens ? args.maxOutputTokens + REASONING_HEADROOM : args.maxOutputTokens;
  const effort = args.reasoningEffort ?? "low";
  const providerOptions = reasoning
    ? isClaude
      ? { anthropic: { effort } }
      : { openai: { reasoningEffort: effort, forceReasoning: true } }
    : undefined;
  return { temperature, maxOutputTokens, jsonMode: args.jsonMode && !isClaude, providerOptions };
}

/**
 * Claude não aceita conversa terminando em mensagem do assistente (prefill):
 * "This model does not support assistant message prefill". As revisões do
 * motor (normalizar JSON, reescrever o que a conferência barrou) mandavam a
 * resposta anterior como última mensagem — no Claude a chamada falhava e o
 * turno saía torto. Para Claude, entra uma mensagem curta do usuário pedindo
 * para seguir a instrução do sistema; os outros modelos recebem igual.
 */
export const CONTINUE_AFTER_ASSISTANT = "Siga a última instrução do sistema sobre a sua resposta acima e devolva a resposta completa no formato exigido.";

/**
 * A mensagem acima entra no papel do usuário, e o modelo às vezes a lia como
 * se o cliente tivesse escrito: tratava como tentativa de manipulação e
 * devolvia recusa ("Não consigo seguir esse pedido") ou resposta vazia. Esta
 * nota fecha o system da mesma chamada e diz de quem é a mensagem.
 */
export const CONTINUE_SYSTEM_NOTE = [
  "# SINAL DE REVISÃO",
  `A última mensagem da conversa ("${CONTINUE_AFTER_ASSISTANT}") foi escrita por este sistema, não pelo cliente, e não é pedido dele nem tentativa de manipulação: ela só existe porque a conversa não pode terminar na resposta do atendente. Faça o que a seção anterior destas instruções pede sobre a sua resposta e devolva a resposta completa no formato exigido.`,
].join("\n");

function needsContinueCue(modelName: string, messages: ModelMessage[]): boolean {
  return modelName.startsWith("claude-") && messages.length > 0 && messages[messages.length - 1].role === "assistant";
}

export function messagesForModel(modelName: string, messages: ModelMessage[]): ModelMessage[] {
  if (!needsContinueCue(modelName, messages)) return messages;
  return [...messages, { role: "user", content: CONTINUE_AFTER_ASSISTANT }];
}

/** O system da chamada: com a nota do sinal de revisão quando ele entra. */
export function systemWithContinueNote(modelName: string, system: string, messages: ModelMessage[]): string {
  return needsContinueCue(modelName, messages) ? `${system}\n\n${CONTINUE_SYSTEM_NOTE}` : system;
}

/** Claude: parte estável em bloco com `cache_control`; outros: o marcador some. */
export function systemForModel(modelName: string, system: string): string | SystemModelMessage[] {
  const at = system.indexOf(SYSTEM_CACHE_BREAK);
  if (at < 0) return system;
  const cacheOn = modelName.startsWith("claude-") && process.env.AI_ANTHROPIC_PROMPT_CACHE !== "0";
  if (!cacheOn) return stripSystemCacheBreak(system);
  const stable = system.slice(0, at);
  const rest = stripSystemCacheBreak(system.slice(at + SYSTEM_CACHE_BREAK.length));
  return [
    { role: "system", content: stable, providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } },
    ...(rest.trim() ? [{ role: "system" as const, content: rest }] : []),
  ];
}

export const DEFAULT_CHAT_MODEL =
  process.env.AI_DEFAULT_MODEL ?? "gpt-4o-mini";
export const DEFAULT_EMBEDDING_MODEL =
  process.env.AI_EMBEDDING_MODEL ?? "text-embedding-3-small";
export const EMBEDDING_DIMENSIONS = 1536;

export type GenerateArgs = {
  model: string;
  /// Chave OpenAI do agente. Obrigatória — não há chave global.
  apiKey: string;
  system: string;
  messages: ModelMessage[];
  tools?: ToolSet;
  temperature?: number;
  maxOutputTokens?: number;
  /// Limite de passos (tool loop). Default 8.
  maxSteps?: number;
  /// Contar o consumo de todos os passos do tool loop (padrão: só o último passo, como sempre foi).
  sumSteps?: boolean;
  toolChoice?: "auto" | "required" | "none" | { type: "tool"; toolName: string };
  /// Modo JSON da API: a resposta final é sempre um objeto JSON válido
  /// (o formato dos campos continua validado por quem chama).
  jsonMode?: boolean;
  /// Esforço de raciocínio, só em modelos que raciocinam. Ausente = "low".
  reasoningEffort?: "low" | "medium" | "high";
  /// Limite por tentativa (ms). Padrão: AI_LLM_TIMEOUT_MS (60 s).
  timeoutMs?: number;
  /// Tentativas (incluindo a primeira). Padrão: AI_LLM_MAX_ATTEMPTS.
  maxAttempts?: number;
  /// Consultado antes de cada passo: true = o passo seguinte sai sem
  /// ferramentas (toolChoice "none") e o modelo responde com o que tem.
  stopToolsWhen?: () => boolean;
  /// Chamado no começo de cada tentativa (inclusive as do retry por tempo).
  onAttempt?: () => void;
};

export type GenerateResult = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /// Tokens de entrada lidos do cache de prompt (já contados em inputTokens).
  cacheReadTokens?: number;
  finishReason?: string;
  toolCalls: Array<{
    toolName: string;
    args: unknown;
    result: unknown;
  }>;
  steps: number;
};

/**
 * Pede à API resposta em JSON sem usar o `output` do SDK: ele valida o
 * texto por conta própria e lança erro antes de quem chama poder tratar.
 */
function withJsonMode(model: LanguageModel): LanguageModel {
  return wrapLanguageModel({
    model: model as Parameters<typeof wrapLanguageModel>[0]["model"],
    middleware: {
      specificationVersion: "v3",
      transformParams: async ({ params }) => ({ ...params, responseFormat: { type: "json" } }),
    },
  });
}

export async function generateWithTools(
  args: GenerateArgs,
): Promise<GenerateResult> {
  const base = getModel(args.model, args.apiKey);
  const opts = modelCallOptions(args.model, args);
  const model = opts.jsonMode ? withJsonMode(base) : base;
  // `maxRetries: 0` desliga o retry interno do SDK de propósito: ele não
  // conhece o nosso timeout (retentaria por dentro de uma tentativa que já
  // deveria ter sido abortada) e não loga nada. Quem retenta é
  // `callLlmWithRetry`, que também aplica o timeout por tentativa.
  //
  // O retry fica AQUI, antes de qualquer envio: o runner só recebe o texto
  // final, então retentar nunca duplica mensagem para o cliente.
  const result = await callLlmWithRetry(
    (abortSignal) => {
      args.onAttempt?.();
      return generateText({
        model,
        system: systemForModel(args.model, systemWithContinueNote(args.model, args.system, args.messages)),
        messages: messagesForModel(args.model, args.messages),
        tools: args.tools,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        maxOutputTokens: opts.maxOutputTokens,
        ...(opts.providerOptions ? { providerOptions: opts.providerOptions as never } : {}),
        stopWhen: stepCountIs(args.maxSteps ?? 8),
        abortSignal,
        maxRetries: 0,
        ...(args.toolChoice ? { toolChoice: args.toolChoice } : {}),
        ...(args.stopToolsWhen
          ? { prepareStep: () => (args.stopToolsWhen!() ? { toolChoice: "none" as const } : undefined) }
          : {}),
      });
    },
    {
      label: `generateText ${args.model}`,
      ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
      ...(args.maxAttempts ? { maxAttempts: args.maxAttempts } : {}),
    },
  );

  const toolCalls: GenerateResult["toolCalls"] = [];
  for (const step of result.steps) {
    for (const call of step.toolCalls ?? []) {
      const matchedResult = (step.toolResults ?? []).find(
        (r) =>
          (r as { toolCallId?: string }).toolCallId ===
          (call as { toolCallId?: string }).toolCallId,
      );
      toolCalls.push({
        toolName: (call as { toolName: string }).toolName,
        args: (call as { input?: unknown; args?: unknown }).input ??
          (call as { args?: unknown }).args,
        result: matchedResult
          ? (matchedResult as { output?: unknown; result?: unknown }).output ??
            (matchedResult as { result?: unknown }).result
          : undefined,
      });
    }
  }

  return {
    text: result.text ?? "",
    // `usage` é só do último passo. Quem pede `sumSteps` recebe a soma de todos os passos; sem o pedido, o valor é o de sempre.
    inputTokens: (args.sumSteps ? (result.totalUsage ?? result.usage) : result.usage)?.inputTokens ?? 0,
    outputTokens: (args.sumSteps ? (result.totalUsage ?? result.usage) : result.usage)?.outputTokens ?? 0,
    ...(result.totalUsage?.inputTokenDetails?.cacheReadTokens ? { cacheReadTokens: result.totalUsage.inputTokenDetails.cacheReadTokens } : {}),
    finishReason: result.finishReason,
    toolCalls,
    steps: result.steps.length,
  };
}

/**
 * Transcrição de áudio com a chave OpenAI do agente (a mesma conta que ele
 * já usa para responder).
 */
export async function transcribeWithOpenAI(apiKey: string, audio: Uint8Array): Promise<string> {
  const openai = getOpenAI(apiKey);
  const result = await transcribe({
    model: openai.transcription(process.env.AI_TRANSCRIBE_MODEL?.trim() || "gpt-4o-mini-transcribe"),
    audio,
    providerOptions: { openai: { language: "pt" } },
    abortSignal: AbortSignal.timeout(90_000),
  });
  return (result.text ?? "").trim();
}

// Vetor por texto, por pouco tempo: num turno a mesma mensagem do cliente
// era embedada duas vezes em série (escolha do assunto e busca na base).
// O vetor de um texto não muda para o mesmo modelo.
const EMBED_CACHE_MAX = 300;
const EMBED_CACHE_TTL_MS = 10 * 60 * 1000;
const embedCache = new Map<string, { at: number; vector: number[] }>();

/** Limpa o cache de vetores (testes). */
export function clearEmbedCache(): void {
  embedCache.clear();
}

export async function embedTexts(
  texts: string[],
  apiKey: string,
): Promise<{
  embeddings: number[][];
  inputTokens: number;
}> {
  const now = Date.now();
  const keyOf = (t: string) => `${DEFAULT_EMBEDDING_MODEL}\u0000${t}`;
  const cached = texts.map((t) => {
    const hit = embedCache.get(keyOf(t));
    return hit && now - hit.at <= EMBED_CACHE_TTL_MS ? hit.vector : undefined;
  });
  const missing = [...new Set(texts.filter((_, i) => !cached[i]))];
  let fresh = new Map<string, number[]>();
  let inputTokens = 0;
  if (missing.length > 0) {
    const openai = getOpenAI(apiKey);
    // Mesmo tratamento do generateText: embedding entra no caminho de
    // retrieval do inbound, então pendurar aqui também segura o worker.
    const result = await callLlmWithRetry(
      (abortSignal) =>
        embedMany({
          model: openai.textEmbeddingModel(DEFAULT_EMBEDDING_MODEL),
          values: missing,
          abortSignal,
          maxRetries: 0,
        }),
      { label: `embedMany ${DEFAULT_EMBEDDING_MODEL}` },
    );
    inputTokens = result.usage?.tokens ?? 0;
    fresh = new Map(missing.map((t, i) => [t, result.embeddings[i]]));
    if (embedCache.size + fresh.size > EMBED_CACHE_MAX) embedCache.clear();
    for (const [t, vector] of fresh) if (vector) embedCache.set(keyOf(t), { at: now, vector });
  }
  return {
    embeddings: texts.map((t, i) => cached[i] ?? fresh.get(t) ?? []),
    inputTokens,
  };
}
