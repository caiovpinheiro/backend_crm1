/**
 * Perfil de conversa por finalidade, memória do que a pessoa contou e
 * resposta em balões. Tudo genérico (sem cliente, setor ou produto) e
 * desligado por padrão: o perfil "support" mantém o comportamento de antes.
 */

import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { BUILTIN_PROFILE_IDS, BUILTIN_PROFILE_PRESETS, CONVERSATION_CRAFT_LINES, MISSION_BLOCK_PRESETS, isBuiltinProfileId, renderPresetGuide } from "@/lib/ai-v2/profile-presets";
import { foldTerm, termsRegex } from "@/lib/ai-v2/vocabulary";

export type V2ConversationProfile = (typeof BUILTIN_PROFILE_IDS)[number];

export const CONVERSATION_PROFILES: V2ConversationProfile[] = [...BUILTIN_PROFILE_IDS];

/** Perfil embutido da configuração; desconhecido ou personalizado = "support". */
export function conversationProfileOf(config: Pick<V2AgentConfig, "conversationProfile">): V2ConversationProfile {
  const p = config.conversationProfile;
  return isBuiltinProfileId(p) ? p : "support";
}

export type V2CustomProfile = { id: string; label: string; guide: string };

/**
 * Perfil personalizado da configuração: id fora dos embutidos E guia escrito.
 * Sem o guia não há o que dizer ao modelo, então o motor segue como "support".
 */
export function customProfileOf(config: Pick<V2AgentConfig, "conversationProfile" | "profileGuide" | "profileLabel">): V2CustomProfile | null {
  const id = config.conversationProfile;
  if (!id || isBuiltinProfileId(id)) return null;
  const guide = config.profileGuide?.trim();
  if (!guide) return null;
  return { id, label: config.profileLabel?.trim() || id, guide };
}

/**
 * Perfil resolvido, embutido ou personalizado, pelo mesmo caminho: id, rótulo
 * e guia. Só jeito de conduzir a conversa: fatos (preço, prazo, condição)
 * continuam vindo das fontes e da conferência. "support" não tem guia.
 */
export function resolvedProfileOf(config: Pick<V2AgentConfig, "conversationProfile" | "profileGuide" | "profileLabel" | "personMemory">): V2CustomProfile | null {
  const custom = customProfileOf(config);
  if (custom) return custom;
  const profile = conversationProfileOf(config);
  if (profile === "support") return null;
  const preset = BUILTIN_PROFILE_PRESETS[profile];
  return { id: preset.id, label: preset.label, guide: renderPresetGuide(preset, memoryFieldsOf(config).length > 0) };
}

/** Bloco do prompt com o jeito de conversar do perfil (vazio no "support"). */
export function profilePromptSection(config: Pick<V2AgentConfig, "conversationProfile" | "profileGuide" | "profileLabel" | "personMemory">): string {
  const p = resolvedProfileOf(config);
  return p ? `# Jeito de conversar (${p.label})\n${p.guide}` : "";
}

/**
 * Condução da conversa: trecho comum a todos os perfis e, se configurado, o
 * bloco da missão. Vazio quando `conversationCraft.enabled` não está ligado
 * (o prompt fica como sempre foi).
 */
export function craftPromptSection(config: Pick<V2AgentConfig, "conversationCraft">): string {
  const craft = config.conversationCraft;
  if (!craft?.enabled) return "";
  const parts = [`# Condução da conversa\n${CONVERSATION_CRAFT_LINES.join("\n")}`];
  const mission = craft.mission ? MISSION_BLOCK_PRESETS[craft.mission] : undefined;
  if (mission) parts.push(`# Missão (${mission.label})\n${mission.lines.join("\n")}`);
  return parts.join("\n\n");
}

/**
 * Venda e pós-venda podem comentar a escolha do cliente ("ótima escolha");
 * no suporte, opinião continua fora do escopo.
 */
export function profileAllowsOpinion(config: Pick<V2AgentConfig, "conversationProfile">): boolean {
  const profile = conversationProfileOf(config);
  return profile === "sales" || profile === "aftercare";
}

export type V2MemoryField = { key: string; label: string };

/** Memória padrão do perfil de venda, quando a configuração não define a sua. */
export const DEFAULT_SALES_MEMORY: V2MemoryField[] = [
  { key: "motivo", label: "Por que quer (objetivo, motivação)" },
  { key: "momento", label: "Quando pretende começar ou decidir" },
  { key: "objecao", label: "O que preocupa ou pesa na decisão" },
  { key: "preferencia", label: "Preferências que contou (formato, horário, orçamento)" },
];

export function memoryFieldsOf(config: Pick<V2AgentConfig, "conversationProfile" | "personMemory">): V2MemoryField[] {
  const own = (config.personMemory ?? []).filter((f) => f.key?.trim() && f.label?.trim());
  if (own.length > 0) return own;
  return conversationProfileOf(config) === "sales" ? DEFAULT_SALES_MEMORY : [];
}

const valueText = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return "";
  }
};

/**
 * "O que você já sabe da pessoa": o que ela contou nos turnos anteriores
 * (guardado em `collected`) e o que ainda falta. O modelo usa para
 * personalizar e não perguntar de novo.
 */
export function memoryPromptSection(
  config: Pick<V2AgentConfig, "conversationProfile" | "personMemory">,
  collected: Record<string, unknown> | undefined,
): string {
  const fields = memoryFieldsOf(config);
  if (fields.length === 0) return "";
  const lines = fields.map((f) => {
    const v = valueText(collected?.[f.key]);
    return `- ${f.label} (chave "${f.key}"): ${v || "ainda não sabe"}`;
  });
  return [
    "# O que você já sabe da pessoa",
    ...lines,
    "Quando a pessoa contar algo disso, guarde em collected com a chave indicada, em poucas palavras, com o que ela disse. Use o que já sabe para personalizar a conversa e não pergunte de novo o que ela já contou.",
  ].join("\n");
}

/** Perguntas que o agente já fez na conversa (frases terminadas em "?"). */
export function askedQuestions(previousMessages: Array<{ role: "user" | "assistant"; content: string }> | undefined, limit = 6): string[] {
  const out: string[] = [];
  for (const m of previousMessages ?? []) {
    if (m.role !== "assistant") continue;
    for (const s of m.content.split(/(?<=[.!?])\s+|\n+/)) {
      const q = s.trim();
      if (q.endsWith("?") && q.length >= 8 && !out.includes(q)) out.push(q);
    }
  }
  return out.slice(-limit);
}

/** Bloco do prompt com as perguntas já feitas (só fora do perfil "support"). */
export function askedQuestionsSection(
  config: Pick<V2AgentConfig, "conversationProfile" | "profileGuide" | "profileLabel">,
  previousMessages: Array<{ role: "user" | "assistant"; content: string }> | undefined,
): string {
  if (conversationProfileOf(config) === "support" && !customProfileOf(config)) return "";
  const qs = askedQuestions(previousMessages);
  if (qs.length === 0) return "";
  return ["# Perguntas que você já fez nesta conversa", ...qs.map((q) => `- ${q}`), "Não repita nenhuma delas, nem com outras palavras. Se a pessoa já respondeu, siga a partir da resposta; se não respondeu, siga a conversa de outro jeito."].join("\n");
}

/** Instrução de balões para o prompt (só com `replyBubbles: "split"`). */
export function bubblesPromptLine(config: Pick<V2AgentConfig, "replyBubbles">): string {
  if (config.replyBubbles !== "split") return "";
  return "Escreva como alguém digitando no WhatsApp: quando a resposta tiver mais de uma ideia, separe em até 3 mensagens curtas, com uma linha em branco entre elas (por exemplo, a reação ao que a pessoa disse, a informação, a pergunta). Não divida listas nem passo a passo.";
}

const LIST_LINE = /^\s*(?:\d+[.)]|[-•*])\s+/m;

/**
 * Divide a resposta em até `max` balões pelas linhas em branco. Lista ou
 * passo a passo não se divide; o que passar do limite vai junto no último.
 */
export function splitReplyBubbles(text: string, max = 3): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (LIST_LINE.test(clean)) return [clean];
  const parts = clean.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return [clean];
  if (parts.length <= max) return parts;
  return [...parts.slice(0, max - 1), parts.slice(max - 1).join("\n\n")];
}

/** Bolha que apresenta o que vem embaixo ("te mandei o curso aqui embaixo"). */
const ANNOUNCES_BELOW = /(?<![\p{L}])(?:aqui\s+embaixo|logo\s+abaixo|aqui\s+abaixo|abaixo|te\s+mandei|te\s+enviei|te\s+envio|vou\s+te\s+mandar|segue\s+(?:o|a|os|as)\s)/iu;

/**
 * Quantas bolhas saem antes do(s) cartão(ões) de produto, como a equipe faz:
 * apresentação → cartão → pergunta. Depois da bolha que anuncia ("aqui
 * embaixo", "te mandei"); senão, antes da última se ela é pergunta. `null`
 * = o cartão vai depois de tudo (uma bolha só, ou nada a reordenar).
 */
export function productCardSlot(bubbles: string[]): number | null {
  if (bubbles.length < 2) return null;
  const announce = bubbles.slice(0, -1).findIndex((b) => ANNOUNCES_BELOW.test(b));
  if (announce >= 0) return announce + 1;
  const last = bubbles[bubbles.length - 1].trim();
  return /\?\s*(?:[\p{Extended_Pictographic}\uFE0F\u200D]\s*)*$/u.test(last) ? bubbles.length - 1 : null;
}

const foldWords = (t: string): string[] =>
  t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter((w) => w.length >= 4);

/**
 * Tira da resposta a pergunta que repete a da mensagem anterior do agente
 * ("Que horas fica bom pra você?" de novo a cada "Só amanhã", "Estou no
 * trabalho"). Fica o resto (o acolhimento, o link); se só sobrava a
 * pergunta, a resposta fica como está.
 */
export function withoutRepeatedQuestion(reply: string, lastAgent: string | null | undefined): string {
  if (!lastAgent?.trim() || !reply.includes("?")) return reply;
  const split = (t: string) => t.split(/(?<=[.!?])\s+/);
  const previous = lastAgent.split(/\n+/).flatMap(split).filter((x) => x.trim().endsWith("?")).map(foldWords).filter((w) => w.length >= 2);
  if (previous.length === 0) return reply;
  const repeats = (sentence: string): boolean => {
    const words = foldWords(sentence);
    if (words.length < 2) return false;
    return previous.some((p) => {
      const shared = words.filter((w) => p.includes(w)).length;
      return shared / Math.min(words.length, p.length) >= 0.75;
    });
  };
  const lines = reply.split(/\n/).map((line) => split(line).filter((sent) => !(sent.trim().endsWith("?") && repeats(sent))).join(" ").trim());
  const out = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return out.split(/\s+/).filter(Boolean).length >= 3 ? out : reply;
}

/**
 * A resposta promete que alguém vai confirmar depois ("isso eu te confirmo aqui").
 * `processSteps`: etapas do processo do negócio (vocabulário do agente). "A
 * gente confirma na <etapa>" adia para o processo, não promete que alguém
 * volta: não vira nota. Sem etapas configuradas, não há essa exceção.
 */
export function promisesConfirmation(reply: string, noSourceMessage?: string, processSteps: string[] = []): boolean {
  if (noSourceMessage?.trim() && reply.includes(noSourceMessage.trim())) return true;
  const stepRe = processSteps.length > 0 ? termsRegex(processSteps) : null;
  const deferral = stepRe ? new RegExp(`(?<![\\p{L}])(?:na|no|pela|pelo)\\s+${stepRe.source}`, "u") : null;
  return reply
    .split(/(?<=[.!?])\s+|\n+/)
    .some((s) =>
      /(?<![\p{L}])(?:te\s+confirmo|eu\s+confirmo|a\s+gente\s+confirma|vou\s+confirmar|confirmo\s+(?:com|pra|para)\s+voc[eê])(?![\p{L}])/iu.test(s) &&
      !(deferral && deferral.test(foldTerm(s))),
    );
}

/**
 * Resposta automática de empresa ("Agradecemos seu contato! Em breve
 * retornaremos", "Esta é uma mensagem automática"): não é lead nem pedido.
 * Duas marcas, ou uma explícita de "mensagem automática". Pergunta direta
 * ao agente (termina em "?") não conta.
 */
export function isAutomatedBusinessReply(text: string | null | undefined): boolean {
  const t = (text ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (!t.trim() || t.trim().endsWith("?")) return false;
  if (/\b(?:mensagem|resposta) automatica\b|\bauto-?resposta\b|\bnao responda (?:a )?esta mensagem\b/.test(t)) return true;
  const marks = [
    /\bagradecemos (?:o |pelo |seu |o seu )?contato\b|\bobrigad[oa] por entrar em contato\b|\bagradecemos a sua mensagem\b/,
    /\bem breve (?:retornaremos|entraremos em contato|um de nossos|nossa equipe)\b|\bretornaremos (?:o mais breve|em breve|assim que)\b/,
    /\bnosso horario de atendimento\b|\bhorario de funcionamento\b|\bde segunda a sexta,? das\b/,
    /\bum de nossos (?:atendentes|consultores|colaboradores)\b|\bnossa equipe (?:ira|vai) (?:te )?atender\b/,
  ];
  return marks.filter((re) => re.test(t)).length >= 2;
}
