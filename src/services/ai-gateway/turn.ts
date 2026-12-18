/**
 * Gateway temporário: o modelo conduz a conversa com as consultas, ações, envio, limites e registro que o CRM já tem.
 * Aqui não há regra de ramo, idioma, moeda nem frase pronta ao cliente: isso vem da organização e do agente.
 */
import { tool, type ModelMessage, type ToolSet } from "ai";
import { z } from "zod";
import { moneyPattern, orgMoney, parseAmount, type OrgMoney } from "@/lib/money";
import { prisma } from "@/lib/prisma";
import type { V2Action, V2AgentConfig, V2CRMContext } from "@/lib/ai-v2/types";
import { getAgentApiKey } from "@/services/ai/agent-key";
import { generateWithTools } from "@/services/ai/provider";
import { allowedFlowIdsFor, schedulingGuideOptions, writableFieldsForGuide } from "@/services/ai-v2/action-policy";
import { executeV2Actions, sendV2TextMessage, v2HumanBehavior, type V2ActionContext, type V2ActionResult } from "@/services/ai-v2/actions";
import { agendaTimezone, isOptOut, normalizeForMatch } from "@/services/ai-v2/agenda";
import { checkV2CostCap } from "@/services/ai-v2/cost-guard";
import { unsupportedFigures } from "@/services/ai-v2/ground-reply";
import { actionStageNames, buildV2ToolSet, currentDateLine, describeAllowedFlows, emojiInstruction } from "@/services/ai-v2/llm";
import { logV2Turn } from "@/services/ai-v2/log";
import { listV2ProductsByPrice } from "@/services/ai-v2/tools";
import { createInternalNoteOnConversation } from "@/services/outbound-messaging";
import { upsertV2ConversationState } from "@/services/ai-v2/state";
import { hasTag } from "./switch";
import { createAgentTask } from "@/services/ai-v2/agent-task";
import { loadIndividualPrices, missingPrices, runWithGatewayPrices } from "./price";
import { withOrgFromCtx } from "@/lib/prisma-helpers";

export type GatewayArgs = {
  orgId: string; conversationId: string; contactId: string; turnId?: string; channel: string; userMessage: string;
  agent: { userId: string; configId: string }; config: V2AgentConfig; context: V2CRMContext; actionCtx: V2ActionContext;
  model?: string; stopTag?: string; versionId?: string; ownsTurn: () => Promise<boolean>;
  /** A conversa já espera a equipe e o agente está configurado para seguir atendendo enquanto isso. */
  queued?: boolean;
  /** `fallbackMessage` da entrada do agente em `ai.gateway`: só existe a chave quando a configuração a trouxe. */
  fallbackMessage?: unknown;
};
type Used = { toolName: string; args: unknown; result: unknown };

/** Valores na moeda da organização na forma que a checagem de valores do motor lê. */
export function canonicalAmounts(text: string, money: OrgMoney): string {
  return text.replace(moneyPattern(money), (all, a?: string, b?: string) => { const n = parseAmount(a ?? b ?? ""); return n === null ? all : ` ${canon(n)} `; });
}
const canon = (n: number) => `R$ ${n.toFixed(2).replace(".", ",")}`;
const bareNumbers = (t: string) => [...t.matchAll(/\d[\d.,]*/g)].map((m) => parseAmount(m[0])).filter((n): n is number => n !== null).map((n) => n.toFixed(2).replace(".", ",")).join(" ");
/** Preços que as consultas devolvem como número, sem símbolo. */
const numericPrices = (json: string) => [...json.matchAll(/"[^"]*(?:price|amount|value|total)[^"]*":\s*"?(\d+(?:\.\d+)?)"?\s*[,}]/gi)].map((m) => canon(Number(m[1]))).join(" ");

/** Fonte de PREÇO da conferência: só o RESULTADO das ferramentas de produto deste turno (sem argumentos escritos pelo modelo, sem outras ferramentas). */
const PRODUCT_TOOLS = new Set(["search_products", "offers_by_price", "send_offer"]);
/** Campos de preço de cada produto devolvido (lista de permissão). Fora: eco da consulta, contagens, ids, nomes, descrição, campos personalizados e qualquer texto livre. */
const PRICE_KEYS = new Set(["price", "priceFormatted", "listPrice", "listPriceFormatted", "discountPercent", "installments", "installmentValue", "installmentValueFormatted", "total", "totalFormatted", "card"]);
export const priceSourceText = (used: Array<{ toolName: string; result: unknown }>): string => {
  const prods = (u: { result: unknown }) => { const r = (u.result ?? {}) as { products?: unknown }; return (Array.isArray(r.products) ? r.products : []).filter((p) => p && typeof p === "object") as Array<Record<string, unknown>>; };
  const mine = used.filter((u) => PRODUCT_TOOLS.has(u.toolName));
  // O texto do cartão leva a descrição do produto: ela e os campos personalizados saem do cartão antes de virar fonte de preço.
  const free = mine.flatMap((u) => prods(u).flatMap((p) => [p.description, ...(Array.isArray(p.customFields) ? p.customFields.map((c) => (c as { value?: unknown })?.value) : [])])).filter((t): t is string => typeof t === "string" && t.trim().length >= 3);
  const clean = (card: string) => free.reduce((t, f) => t.split(f.trim()).join(" "), card);
  return mine.map((u) => {
    const parts: unknown[] = prods(u).map((p) => Object.fromEntries(Object.entries(p).filter(([k]) => PRICE_KEYS.has(k)).map(([k, v]) => [k, k === "card" && typeof v === "string" ? clean(v) : v])));
    const sent = (u.result as { sent?: unknown } | null)?.sent;
    if (typeof sent === "string") parts.push({ card: clean(sent) });
    return JSON.stringify(parts);
  }).join("\n");
};

/**
 * Valor em dinheiro e percentual da resposta que NÃO estão na fonte, por comparação EXATA do número ("5%" não vale por "25%", "R$ 250,00" não vale por "R$ 1.250,00").
 * O que não é dinheiro nem percentual com símbolo (por extenso, "metade") segue a checagem do motor, só com a mesma fonte.
 */
export function unsourcedFigures(reply: string, source: string, money: OrgMoney): string[] {
  const src = `${canonicalAmounts(source, money)} ${numericPrices(source)}`;
  const okMoney = new Set([...src.matchAll(/R\$ (\d+,\d{2})/g)].map((m) => m[1]));
  const okPct = new Set<number>([...source.matchAll(/(\d+(?:[.,]\d+)?)\s?%/g)].map((m) => Number(m[1].replace(",", "."))));
  for (const m of source.matchAll(/"[^"]*(?:discount|percent|desconto)[^"]*":\s*"?(\d+(?:\.\d+)?)/gi)) okPct.add(Number(m[1]));
  const out = new Set<string>(), canonical = canonicalAmounts(reply, money);
  for (const m of canonical.matchAll(/R\$ (\d+,\d{2})/g)) if (!okMoney.has(m[1])) out.add(`R$ ${m[1]}`);
  for (const m of reply.matchAll(/(\d+(?:[.,]\d+)?)\s?%/g)) if (!okPct.has(Number(m[1].replace(",", ".")))) out.add(m[0].trim());
  for (const t of unsupportedFigures(canonical, [src, source], [])) if (!/R\$|%/.test(t)) out.add(t);
  return [...out];
}

/** A regra citada pelo modelo existe mesmo na configuração? Quatro palavras seguidas bastam. */
export function citesRule(quote: string, rules: string): boolean {
  const w = normalizeForMatch(quote).split(" "), all = ` ${normalizeForMatch(rules)} `;
  return w.length >= 4 && w.some((_, i) => i + 4 <= w.length && all.includes(` ${w.slice(i, i + 4).join(" ")} `));
}

/** Frases da mensagem que o conferente apontou. null = a conferência não funcionou. */
export function flaggedSentences(message: string, verdict: string | null | undefined): string[] | null {
  const v = (verdict ?? "").trim();
  if (!v) return null;
  if (/^ok\b/i.test(v)) return [];
  const all = sentences(message), key = (x: string) => normalizeForMatch(x), lines = v.split("\n").map((l) => key(l.replace(/^[\s\d.)*•-]+/, ""))).filter((l) => l.length > 3);
  const hit = all.filter((x) => key(x).length > 3 && lines.some((l) => l.includes(key(x)) || key(x).includes(l)));
  // Apontou algo que não casa com nenhuma frase: vale para a mensagem toda.
  return hit.length ? hit : lines.length ? all : null;
}
const sentences = (t: string) => t.split(/(?<=[.!?])\s+|\n+/).filter((x) => x.trim());

type GatewayOut = { sentReply?: string; handoff: boolean; closed: boolean };

/** Motivos de envio barrado em que o silêncio é de propósito: uma pessoa ou outra mensagem do cliente já cobre a conversa. Fora daqui, não enviar exige nota e mensagem reserva. */
const QUIET_SEND_REASONS = new Set(["superseded", "generation_superseded", "human_last_outbound", "human_replied_during_run", "assignee_changed", "assignee_not_ai"]);
/** Envio barrado pela lista de telefones da plataforma (trava geral, fora do gateway): a equipe recebe só a nota; nenhuma mensagem sai, nem a reserva. */
/** Notas que o próprio atendimento grava sozinho (falha, preço sem valor, pedido de parar não gravado): avisam a equipe, mas NÃO registram uma ação do atendimento e nunca provam nada ao conferente. */
const SAFE_PATH_NOTE = "O atendimento automático não respondeu a esta mensagem";
const STOP_UNSAVED_NOTE = "Pedido de parar de receber mensagens NÃO gravado";
const NO_PRICE_NOTE = "Sem valor confirmado para este cliente";
const COULD_NOT_ANSWER_NOTE = "O agente não conseguiu responder a esta mensagem";
const AUTOMATIC_NOTE_PREFIXES = [SAFE_PATH_NOTE, STOP_UNSAVED_NOTE, NO_PRICE_NOTE, COULD_NOT_ANSWER_NOTE];
const NOTE_ONLY_SEND_REASONS = new Set(["phone_allowlist", "phone_allowlist_error"]);
/** Ações que já falam com o cliente ou entregam a conversa à equipe: com elas, um turno sem texto não é silêncio. */
const COVERS_SILENCE = new Set(["send_message_model", "send_product", "send_whatsapp_template", "send_whatsapp_flow", "send_material_attachment", "ask_with_options", "start_survey", "send_message", "handoff"]);
/** A última mensagem que o cliente recebeu já é este texto: a mensagem reserva não sai de novo em sequência (a nota sai). */
async function repeatsLastOutbound(a: GatewayArgs, text: string): Promise<boolean> {
  const last = await prisma.message.findFirst({ where: { conversationId: a.conversationId, direction: "out", isPrivate: false, messageType: { not: "note" } }, orderBy: { createdAt: "desc" }, select: { content: true } }).catch(() => null);
  return !!last?.content && normalizeForMatch(last.content) === normalizeForMatch(text);
}

/**
 * Caminho seguro quando o gateway não consegue responder: o modelo do motor atual NUNCA assume. Nota interna para a equipe
 * dizendo o que houve + a mensagem reserva já configurada no agente (só sai se a nota ficou gravada); sem mensagem, silêncio + nota.
 */
export async function runGatewayFallback(a: GatewayArgs, reason: string, opts: { noMessage?: boolean } = {}): Promise<GatewayOut> {
  const t0 = Date.now();
  const noted = (await a.ownsTurn().catch(() => false)) && (await createInternalNoteOnConversation({ conversationId: a.conversationId, actor: { id: a.agent.userId, organizationId: a.orgId },
    content: `${SAFE_PATH_NOTE} (${reason}). Mensagem do cliente: ${a.userMessage.slice(0, 300)}. A equipe precisa ver esta conversa.` }).then((r) => r.ok, () => false));
  // Texto próprio do gateway (configuração) vale no lugar do texto do agente; presente e inválido = sem mensagem (só a nota); ausente = o texto do agente.
  const own = typeof a.fallbackMessage === "string" ? a.fallbackMessage.trim() : "";
  const reserve = a.config.fallback?.error?.message as unknown;
  // `noMessage`: não se sabe se a pessoa pediu para parar (etiqueta ilegível) = só a nota. Texto reserva que não é texto = sem mensagem, nunca erro.
  const msg = opts.noMessage ? undefined : "fallbackMessage" in a ? (own || undefined) : typeof reserve === "string" ? reserve.trim() || undefined : undefined;
  // Quem pediu para parar (etiqueta gravada) só tem a nota para a equipe. Etiqueta ilegível: o lado seguro é não enviar a mensagem (a nota sai).
  const stoppedOrUnknown = !!msg && (await hasTag(a.orgId, a.contactId, a.stopTag).catch(() => true));
  let sent = false;
  if (noted && msg && !stoppedOrUnknown && (await a.ownsTurn().catch(() => false)) && !(await repeatsLastOutbound(a, msg))) {
    sent = !!(await (async () => sendV2TextMessage({ conversationId: a.conversationId, contactId: a.contactId, agentUserId: a.agent.userId, text: msg, channel: a.channel, autonomyMode: a.actionCtx.autonomyMode, humanBehavior: v2HumanBehavior(a.config as never) }))().catch(() => ({ sent: false }))).sent;
  }
  await logV2Turn({ organizationId: a.orgId, conversationId: a.conversationId, agentId: a.agent.configId, turnId: a.turnId, inboundText: a.userMessage, crmContext: a.context, prompt: "gateway",
    executedActions: [], discardedActions: [{ type: "no_reply", reason: `gateway_safe_fallback:${reason}` } as never], reply: sent ? msg : undefined, handoff: false, error: reason, latencyMs: Date.now() - t0,
    inputTokens: 0, outputTokens: 0, owner: "agente", stage: "active", versionId: a.versionId, toolCalls: [] }).catch(() => undefined);
  return { sentReply: sent ? msg : undefined, handoff: false, closed: false };
}

/** Preços do cliente (negócios abertos) valem só dentro deste turno. Exceção interna = caminho seguro, nunca o modelo do motor atual. */
export async function runGatewayTurn(a: GatewayArgs): Promise<GatewayOut> {
  const progress: { sent?: string } = {};
  try {
    const individual = await loadIndividualPrices(a.orgId, a.contactId);
    return await runWithGatewayPrices(individual, () => runGatewayTurnInner(a, progress));
  } catch {
    // Resposta já enviada ao cliente: não sai segunda mensagem nem nota de falha; só o registro no log do turno.
    if (progress.sent) {
      await logV2Turn({ organizationId: a.orgId, conversationId: a.conversationId, agentId: a.agent.configId, turnId: a.turnId, inboundText: a.userMessage, crmContext: a.context, prompt: "gateway", executedActions: [],
        discardedActions: [{ type: "no_reply", reason: "gateway_exception_after_send" } as never], reply: undefined, handoff: false, error: "gateway_exception_after_send", latencyMs: 0, inputTokens: 0, outputTokens: 0,
        owner: "agente", stage: "active", versionId: a.versionId, toolCalls: [] }).catch(() => undefined);
      return { sentReply: progress.sent, handoff: false, closed: false };
    }
    return runGatewayFallback(a, "gateway_exception");
  }
}

/** Nunca devolve null: depois que o gateway aceita o turno, o motor atual não responde. */
async function runGatewayTurnInner(a: GatewayArgs, progress: { sent?: string }): Promise<GatewayOut> {
  const t0 = Date.now(), done: V2ActionResult[] = [], used: Used[] = [];
  let noHumanOwner = false, tokensIn = 0, tokensOut = 0, wantsTeam: string | null = null, silent = false, looked = false, stopFailed = false;
  const act = async (action: V2Action) => {
    if (!(await a.ownsTurn())) return { ok: false, error: "turn_lost" };
    const r = await executeV2Actions([action], a.actionCtx);
    done.push(...r.results);
    const x = r.results[0] as (V2ActionResult & { text?: string; whenText?: string }) | undefined;
    return { ok: x?.ok === true, error: x?.error, ...(x?.text ? { sent: x.text } : {}), ...(x?.whenText ? { when: x.whenText } : {}) };
  };
  const tellTeam = async (content: string) => (await a.ownsTurn()) && createInternalNoteOnConversation({ conversationId: a.conversationId, actor: { id: a.agent.userId, organizationId: a.orgId }, content }).then((r) => r.ok, () => false);
  const log = (reply: string | undefined, handoff = false, error?: string) => logV2Turn({
    organizationId: a.orgId, conversationId: a.conversationId, agentId: a.agent.configId, turnId: a.turnId, inboundText: a.userMessage,
    crmContext: a.context, prompt: "gateway", executedActions: done, discardedActions: [...(silent ? [{ type: "no_reply", reason: "nothing to answer" } as never] : []), ...(noHumanOwner ? [{ type: "request_without_human_owner", reason: "pedido de condição sem responsável humano (só o usuário do agente)" } as never] : [])],
    reply, handoff, error: error ?? (stopFailed ? "opt_out_not_saved" : undefined), latencyMs: Date.now() - t0, inputTokens: tokensIn, outputTokens: tokensOut,
    owner: "agente", stage: "active", versionId: a.versionId, toolCalls: used,
  }).catch(() => undefined);

  // Teto de gasto do agente atingido, ou consulta do teto falhou: caminho seguro (nota + mensagem reserva), nunca o modelo do motor atual.
  const cap = await checkV2CostCap({ config: a.config, agentId: a.agent.configId, organizationId: a.orgId, inputTokens: 0, outputTokens: 0 }).catch(() => ({ allowed: false }));
  if (!cap.allowed) return runGatewayFallback(a, "cost_cap");

  const [apiKey, money, stages, flows, stopped] = await Promise.all([
    getAgentApiKey(a.agent.configId), orgMoney(a.orgId), actionStageNames(a.config, null), describeAllowedFlows(allowedFlowIdsFor(a.config)).catch(() => []), hasTag(a.orgId, a.contactId, a.stopTag).catch(() => "unreadable" as const),
  ]);
  // Etiqueta de parar ilegível: não se sabe se a pessoa pediu para parar. Só a nota para a equipe, com motivo próprio, e nenhuma mensagem ao cliente.
  if (stopped === "unreadable") return runGatewayFallback(a, "stop_tag_unreadable", { noMessage: true });
  const rules = [a.config.globalRules.map((x) => `- ${x}`).join("\n"), ...a.config.themes.map((t) => `## ${t.name}\n${t.instructions}`)].join("\n\n");

  const tools: ToolSet = {};
  const add = <T extends z.ZodTypeAny>(name: string, description: string, inputSchema: T, run: (x: z.infer<T>) => Promise<unknown>) => {
    tools[name] = tool({ description, inputSchema: inputSchema as z.ZodTypeAny, execute: async (x: unknown) => { const result = await run(x as z.infer<T>); used.push({ toolName: name, args: x, result }); return result; } });
  };
  const names = <T extends { id: string; name: string }>(l: T[]) => l.map((x) => x.name) as [string, ...string[]];
  for (const [name, t] of Object.entries(buildV2ToolSet({ config: a.config, context: a.context, agentId: a.agent.configId, apiKey }).tools)) {
    const run = t.execute as ((x: unknown, o: unknown) => Promise<unknown>) | undefined;
    tools[name] = { ...t, execute: async (x: unknown, o: unknown) => { const result = await run?.(x, o); looked = true; used.push({ toolName: name, args: x, result }); return result; } } as ToolSet[string];
  }
  if (a.config.productPolicy?.enabled && a.config.productPolicy.sendCard !== false) add("send_offer", "Envia ao cliente o cartão oficial de um item já consultado (nome, valor e condições).", z.object({ productId: z.string() }), async ({ productId }) => {
    const r = await act({ type: "send_product", productId });
    if (!r.ok && missingPrices().has(productId)) return { ok: false, error: "no_confirmed_price", note: "Sem valor confirmado para este cliente: o cartão não é enviado. Não informe valor." };
    return r;
  });
  if (a.config.productPolicy?.enabled) add("offers_by_price", "Lista os itens do catálogo em ordem de preço final. Única fonte para dizer qual é o mais barato, o mais caro, a partir de quanto ou o que cabe num valor. filter = palavras do próprio catálogo para restringir (tipo, categoria, modalidade); sem filtro, vale o catálogo todo.", z.object({ order: z.enum(["lowest", "highest"]), filter: z.string().optional() }), async (x) => { looked = true; return listV2ProductsByPrice({ ...x, allowedIds: a.config.productPolicy?.allowedProductIds, priceChannel: a.config.productPolicy?.priceChannel }); });
  if (flows.length) add("send_form", "Envia um formulário deste negócio para o cliente preencher na conversa. O nome diz para que serve; siga as regras do negócio sobre quando enviar.", z.object({ form: z.enum(names(flows)) }), ({ form }) => act({ type: "send_whatsapp_flow", flowId: flows.find((f) => f.name === form)!.id }));
  if (stages.length) add("move_stage", "Move o negócio para a etapa que corresponde ao ponto em que a conversa está. Use assim que a situação descrita nas regras do negócio acontecer, no mesmo turno.", z.object({ stage: z.enum(names(stages)) }), ({ stage }) => act({ type: "move_stage", stageId: stages.find((s) => s.name === stage)!.id }));
  const fields = writableFieldsForGuide(a.config);
  if (fields.length) add("update_field", "Grava no cadastro uma informação que o cliente deu.", z.object({ field: z.enum(fields.map((f) => f.label) as [string, ...string[]]), value: z.string() }), ({ field, value }) => { const f = fields.find((x) => x.label === field)!; return act({ type: "update_field", entity: f.entity, field: f.key, value }); });
  const sch = schedulingGuideOptions(a.config);
  if (sch && !stopped) add("schedule_followup", `Agenda uma retomada quando o cliente pede para falar depois. at = AAAA-MM-DDTHH:mm local; sem hora definida, omita (vale daqui a ${sch.laterDefaultHours} h). Até ${sch.maxDaysAhead} dias.${sch.window ? ` Horários permitidos: ${sch.window}.` : ""}`, z.object({ at: z.string().optional(), reason: z.string(), resume: z.string() }), (x) => act({ type: "schedule_message", ...x }));
  add("stop_messages", "Registra que a pessoa não quer mais receber mensagens. Vale qualquer jeito de pedir, em qualquer idioma, com abreviação ou indireto. Não vale para quem só recusou um item, um preço ou uma condição.", z.object({}), async () => {
    // Já ter a etiqueta conta como gravado; etiqueta ausente na conta é criada (mesmo upsert do passo add_tag das automações).
    let saved = await hasTag(a.orgId, a.contactId, a.stopTag);
    if (!saved && a.stopTag) { await act({ type: "add_tag", tag: a.stopTag }); saved = await hasTag(a.orgId, a.contactId, a.stopTag); }
    if (!saved && a.stopTag && (await a.ownsTurn())) {
      await prisma.tag.upsert({ where: { organizationId_name: { organizationId: a.orgId, name: a.stopTag } }, create: withOrgFromCtx({ name: a.stopTag }), update: {} }).catch(() => undefined);
      await act({ type: "add_tag", tag: a.stopTag }); saved = await hasTag(a.orgId, a.contactId, a.stopTag);
    }
    if (sch) await act({ type: "cancel_scheduled" });
    stopFailed = !saved;
    if (saved) return { ok: true, note: "Registrado. Confirme em uma frase curta, sem oferta nem pergunta." };
    // Não gravou: a equipe é avisada e a conversa vai para a fila; o cliente não ouve que o envio parou.
    const why = `${STOP_UNSAVED_NOTE} (etiqueta indisponível). Cliente pediu para parar: não enviar nada por iniciativa do agente até a equipe tratar.`;
    const noted = await tellTeam(why);
    if (!a.queued) wantsTeam = why;
    return { ok: false, note: noted ? "Não foi possível registrar. Diga que entendeu o pedido e que a equipe foi avisada, sem afirmar que o envio já parou." : "Não foi possível registrar nem avisar a equipe. Diga só que entendeu o pedido; NÃO diga que a equipe foi avisada nem que o envio parou." };
  });
  if (stopped) add("no_reply_needed", "A pessoa já pediu para não receber mensagens e agora só confirmou ou agradeceu, sem perguntar nada: não envia resposta.", z.object({}), async () => { silent = true; return { ok: true }; });
  add("request_better_terms", "Registra para a equipe que a pessoa pediu condição melhor (abatimento, prazo ou forma de pagamento diferentes do que foi informado). Só grava o pedido: não concede nada, não transfere. Depois diga apenas que o pedido ficou registrado para análise, sem prometer aprovação, valor ou prazo de resposta.", z.object({ request: z.string() }), async ({ request }) => {
    // Tarefa para um responsável humano (destino padrão ou dono do negócio); se só sobrar o próprio agente, registra e marca no log do turno.
    const dest = a.config.handoff?.defaultDestination;
    let human = !!(dest?.id && (dest.type === "department" || dest.type === "user"));
    if (!human && a.actionCtx.dealId) { const ow = (await prisma.deal.findFirst({ where: { id: a.actionCtx.dealId }, select: { ownerId: true } }).catch(() => null))?.ownerId; human = !!ow && ow !== a.agent.userId; }
    const task = await createAgentTask({ contactId: a.contactId, dealId: a.actionCtx.dealId, agentUserId: a.agent.userId, destination: dest, type: "TASK", content: `Pedido de condição: ${request}` }).then(() => true, () => false);
    if (!human) noHumanOwner = true;
    const noted = await tellTeam(`Pedido de condição: ${request}`);
    if (!task && !noted) return { ok: false, note: "O pedido NÃO foi registrado. Não diga que ficou registrado; diga o que existe nas consultas e siga o atendimento." };
    return { ok: true, note: "Pedido registrado para análise. Diga só isso: não prometa aprovação, valor nem prazo. Nada foi concedido." };
  });
  add("answer_not_found", "Registra uma pergunta que as fontes deste negócio não respondem, depois de consultar. Não transfere a conversa.", z.object({ question: z.string() }), async ({ question }) => {
    if (!looked && Object.keys(tools).includes("knowledge_search")) return { ok: false, note: "Consulte as fontes antes de concluir que não há resposta." };
    await act({ type: "record_knowledge_gap", question });
    return { ok: true, note: "Diga com honestidade que não tem essa informação, responda o que você sabe e siga a conversa." };
  });
  add("call_team", "Chama a equipe. Só em três casos: a pessoa pediu para falar com alguém; uma regra deste negócio manda chamar nesta situação (copie o trecho em evidence); há risco à segurança ou à saúde. Vale também a regra que deixa o próximo passo (confirmar, reservar, verificar, retornar) com uma pessoa: combinou esse passo, chame no mesmo turno. Dúvida sem resposta, pedido de desconto ou objeção não são motivo por si.", z.object({ cause: z.enum(["customer_asked", "business_rule", "safety"]), evidence: z.string(), summary: z.string() }), async ({ cause, evidence, summary }) => {
    if (cause === "business_rule" && !citesRule(evidence, rules)) return { ok: false, note: "Nenhuma regra deste negócio manda chamar a equipe nesta situação. Continue atendendo." };
    // O aviso só existe se ficar gravado para a equipe, também quando a conversa já está na fila.
    if (!(await tellTeam(summary))) return { ok: false, note: "O aviso NÃO foi registrado. Não diga que avisou nem que alguém vai retornar; ajude no que puder agora." };
    if (!a.queued) wantsTeam = summary;
    return { ok: true, saved: summary, note: "Aviso registrado para a equipe. Pode não haver ninguém disponível agora: não diga prazo nem que alguém já vem, e diga que você continua aqui." };
  });

  const rows = await prisma.message.findMany({ where: { conversationId: a.conversationId, isPrivate: false, messageType: { not: "note" } }, orderBy: { createdAt: "desc" }, take: 30, select: { direction: true, content: true, createdAt: true } });
  const messages: ModelMessage[] = rows.reverse().map((m) => ({ role: m.direction === "out" ? "assistant" as const : "user" as const, content: m.content || "[mídia]" }));
  while (messages.at(-1)?.role === "user") messages.pop();
  messages.push({ role: "user", content: a.userMessage });
  // Só os avisos que este agente gravou: nota de pessoa da equipe não entra no texto de quem fala com o cliente.
  // Só ação do atendimento gravada NESTA conversa: a nota é do agente, existe como nota privada desta conversa (a tabela de notas é por contato, não por conversa) e não é um aviso automático.
  const here = rows.length ? new Set((await prisma.message.findMany({ where: { conversationId: a.conversationId, isPrivate: true, messageType: "note", createdAt: { gte: rows[0].createdAt } }, orderBy: { createdAt: "desc" }, take: 40, select: { content: true } })).map((m) => m.content)) : new Set<string | null>();
  const told = rows.length ? (await prisma.note.findMany({ where: { contactId: a.contactId, userId: a.agent.userId, createdAt: { gte: rows[0].createdAt } }, orderBy: { createdAt: "desc" }, take: 40, select: { content: true } }))
    .map((n) => n.content).filter((c) => here.has(c) && !AUTOMATIC_NOTE_PREFIXES.some((p) => c.startsWith(p))).slice(0, 5).map((c) => c.slice(0, 300)) : [];
  const system = [
    "Você conduz a conversa até o objetivo: entenda o que a pessoa quer, consulte dados reais, argumente, trate objeções e proponha um próximo passo.",
    "Responda no idioma em que a pessoa escreve, do jeito de uma conversa: curto, uma pergunta por vez.",
    "Valores, prazos e condições: só os que vieram de uma consulta deste turno (regras do negócio dizem como agir, não valem como preço). Nunca crie desconto nem aceite valor proposto pelo cliente. Pedido de condição melhor: chame request_better_terms e diga só que ficou registrado para análise. Item que a consulta devolve sem valor confirmado: não informe valor. Para citar valor ou percentual, consulte de novo neste turno: só vale o que a consulta devolveu agora. Se pedirem um valor não autorizado, reconheça a intenção, diga o limite, procure nas consultas o item real que cabe e, se nenhum couber, diga o menor valor que existe (offers_by_price).",
    "Nunca encerre quem demonstrou intenção de fechar. Não prometa atendimento humano imediato. Só diga que fez, anotou, avisou ou reservou algo quando a ferramenta devolveu ok neste turno ou quando está nos avisos já gravados. Só diga que alguém vai confirmar ou retornar se a equipe foi avisada disso com call_team.",
    "Quando a pessoa volta depois de um tempo, retome do ponto em que vocês pararam.",
    told.length ? `Avisos que você já gravou para a equipe nesta conversa: ${JSON.stringify(told)}. Se perguntarem, confirme o que está aqui. Avise de novo só quando houver informação nova.` : "",
    a.queued ? "A equipe já foi avisada desta conversa e pode demorar. Continue atendendo normalmente." : "",
    stopped ? "Esta pessoa pediu para não receber mensagens. Só responda ao que ela perguntar, sem oferta." : "",
    isOptOut(a.userMessage, a.config.autoSend?.optOutTerms) ? "A última mensagem traz um termo que este negócio trata como pedido para parar de receber mensagens. Se for isso, chame stop_messages; se ela só recusou um item ou uma condição, siga o atendimento." : "",
    currentDateLine(agendaTimezone(a.config)), a.config.tone, emojiInstruction(a.config.emojis), rules,
    `Cadastro: ${JSON.stringify({ contato: a.context.citableContact ?? null, negocio: a.context.citableDeal ?? null, etapa: a.context.selectedDealRaw?.["stage"] ?? null })}`,
  ].filter(Boolean).join("\n\n");

  const internal = (await prisma.message.findMany({ where: { conversationId: a.conversationId, isPrivate: true }, orderBy: { createdAt: "desc" }, take: 8, select: { content: true } })).map((m) => m.content?.slice(0, 300));
  const pending = async () => (await prisma.aIV2ScheduledSend.findMany({ where: { conversationId: a.conversationId, status: "PENDING" }, orderBy: { dueAt: "asc" }, take: 3, select: { dueAt: true, reason: true } })).map((x) => ({ quando: x.dueAt.toLocaleString("sv-SE", { timeZone: agendaTimezone(a.config) }), motivo: x.reason }));

  const ask = async (extra: ModelMessage[], noTools = false) => {
    const r = await generateWithTools({ model: a.model ?? a.config.model, apiKey, system, messages: [...messages, ...extra], tools, maxSteps: 7, sumSteps: true, maxOutputTokens: 900, ...(noTools ? { toolChoice: "none" as const } : {}) });
    tokensIn += r.inputTokens; tokensOut += r.outputTokens;
    return r.text.trim();
  };
  /** Pede uma nova redação com o que já foi consultado à vista (a chamada nova não vê as consultas anteriores). */
  const redo = (draft: string, why: string) => ask([...(draft ? [{ role: "assistant" as const, content: draft }] : []), { role: "user", content: `[sistema] ${why} Já consultado e feito neste turno: ${JSON.stringify(used).slice(0, 8000)}. Escreva só a mensagem ao cliente.` }], true).catch(() => "");

  let reply = "";
  try { reply = await ask([]); } catch {
    // Nada foi enviado nem executado: o motor atual assume o mesmo turno.
    if (done.length === 0) return runGatewayFallback(a, "model_error");
  }
  if (silent) { await log(undefined); return { handoff: false, closed: false }; }
  if (!reply) reply = await redo("", "Responda agora ao cliente.");

  const clientText = messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n");
  const invented = (t: string, _client: string[]) => unsourcedFigures(t, priceSourceText(used), money);
  const quoted: string[] = []; void clientText; void bareNumbers;
  const without = (t: string, client: string[]) => sentences(t).filter((x) => !invented(x, client).length).join(" ").trim();
  /** Valor que só o cliente disse: citar pode, aceitar não. Só passa com um "não" claro; na dúvida, o valor sai. */
  const onlyQuotes = async (t: string, figures: string[]) => {
    const r = await generateWithTools({ model: a.model ?? a.config.model, apiKey, tools: {}, maxSteps: 1, maxOutputTokens: 200, system: "Você confere uma mensagem de atendimento. Responda só SIM ou NAO.", messages: [{ role: "user", content: `O cliente propôs ou citou ${figures.join(", ")}. A mensagem abaixo aceita, confirma ou oferece esse valor como preço, desconto ou condição?\n\n${t}` }] }).catch(() => null);
    if (r) { tokensIn += r.inputTokens; tokensOut += r.outputTokens; }
    return normalizeForMatch(r?.text) === "nao";
  };
  const checked = async (text: string) => {
    let t = text;
    const bad = invented(t, quoted);
    if (bad.length) t = await redo(t, `A mensagem cita ${bad.join(", ")}, que não veio das regras nem de consulta. Refaça sem isso.`) || t;
    // Insistiu: sai a frase com o valor sem fonte, fica o resto.
    if (invented(t, quoted).length) t = without(t, quoted);
    const said = invented(t, []);
    if (!said.length || await onlyQuotes(t, said)) return t;
    const again = await redo(t, `${said.join(", ")} só foi dito pelo cliente e não está autorizado. Refaça sem aceitar nem oferecer esse valor.`);
    return invented(again, []).length ? without(again, []) : again;
  };
  /** O que a mensagem diz que foi feito, ou que alguém fará, sem registro que confirme. */
  const unproven = async (t: string): Promise<string[] | null> => {
    const facts = JSON.stringify({ registros_gravados_antes: told.map((texto) => ({ tipo: "nota para a equipe gravada pelo atendimento em turno anterior", texto })), feito_neste_turno: used.map((u) => ({ ferramenta: u.toolName, pedido: u.args, resultado: /search/.test(u.toolName) ? "consulta" : u.result })), registros_internos_anteriores: internal, retomadas_agendadas: await pending().catch(() => []), conversa_na_fila_da_equipe: a.queued === true }).slice(0, 10500);
    for (let i = 0; i < 2; i++) {
      const r = await generateWithTools({ model: a.model ?? a.config.model, apiKey, tools: {}, maxSteps: 1, maxOutputTokens: 400, system: "Você confere uma mensagem de atendimento antes do envio, comparando com os registros do sistema. Aponte só as frases que: (1) afirmam que o atendimento já fez, anotou, avisou, reservou, enviou, alterou ou agendou algo que não aparece nos registros com resultado ok e sobre o mesmo assunto, ou negam ter feito o que os registros mostram; (2) prometem que uma pessoa ou a equipe vai confirmar, retornar ou resolver, ou que o atendimento fará algo mais tarde, sem aviso à equipe ou agendamento registrado sobre isso; (3) prometem aprovação, concessão ou prazo de resposta a pedido de condição melhor (request_better_terms só prova que o pedido foi registrado, nunca que será aprovado nem quando será respondido); (4) dizem qual item é o mais barato, o mais caro ou o menor preço sem offers_by_price, ou diferente do que ela devolveu. Registros de turnos anteriores (registros_gravados_antes, registros_internos_anteriores) provam que a equipe foi avisada ou que o pedido foi registrado quando tratam do mesmo assunto da frase: a frase que só confirma isso ao cliente que perguntou não é apontada. Nunca provam nada a fala do cliente, o texto da própria mensagem e as regras do negócio. Não aponte: informação sobre regras e funcionamento do negócio, perguntas, ofertas de ajuda, o que o cliente fará, o que já foi dito como impossível. Copie cada frase apontada, uma por linha, sem comentar. Se não houver, responda só OK.", messages: [{ role: "user", content: `Registros: ${facts}\n\nCliente: ${a.userMessage}\n\nMensagem a conferir:\n${t}` }] }).catch(() => null);
      if (r) { tokensIn += r.inputTokens; tokensOut += r.outputTokens; }
      const found = flaggedSentences(t, r?.text);
      if (found) return found;
    }
    return null;
  };
  /** Frase sem registro: primeiro a chance de fazer de verdade; insistiu, a frase sai. null = sem conferência possível. */
  const honest = async (text: string): Promise<string | null> => {
    const bad = await unproven(text);
    if (!bad?.length) return bad && text;
    const t = (await ask([{ role: "assistant", content: text }, { role: "user", content: `[sistema] Esta mensagem NÃO foi enviada: "${bad.join(" ")}" não confere com os registros. Se a ação cabe e há ferramenta, execute agora; senão, refaça sem afirmar nem prometer isso. Já consultado e feito neste turno: ${JSON.stringify(used).slice(0, 8000)}. Escreva só a mensagem ao cliente.` }]).catch(() => "")) || text;
    const still = await unproven(t);
    if (!still?.length) return still && t;
    const left = sentences(t).filter((x) => !still.includes(x)).join(" ").trim();
    return left || (await redo(t, "Nada disso foi feito. Diga com honestidade o que você não conseguiu fazer e o que pode fazer agora, sem prometer ação de ninguém."));
  };
  const send = (text: string) => sendV2TextMessage({
    conversationId: a.conversationId, contactId: a.contactId, agentUserId: a.agent.userId, text, channel: a.channel,
    autonomyMode: a.actionCtx.autonomyMode, humanBehavior: v2HumanBehavior(a.config as never),
  });
  const proven = await honest(reply);
  if (proven === null && done.length === 0 && wantsTeam === null) return runGatewayFallback(a, "claims_unchecked");
  if (silent) { await log(undefined); return { handoff: false, closed: false }; }
  reply = await checked(proven ?? "");
  // Item sem valor confirmado para este cliente: a equipe fica sabendo (uma nota por turno).
  if (missingPrices().size) await tellTeam(`${NO_PRICE_NOTE}: ${[...missingPrices().values()].slice(0, 5).join("; ")}. O agente não informou valor. Confirme o valor aplicável.`);
  const spare = reply ? "" : a.config.fallback?.error?.message ?? "";
  if (spare) {
    // A mensagem reserva do agente costuma dizer que a equipe vai ver: só sai se a equipe for mesmo avisada.
    const why = `${COULD_NOT_ANSWER_NOTE}: ${a.userMessage.slice(0, 500)}`;
    if (await tellTeam(why)) { reply = spare; if (!a.queued) wantsTeam ??= why; }
  }
  const toTeam = async () => (await act({ type: "handoff", reason: wantsTeam! })).ok;
  if (!reply) {
    // Sem resposta: o pedido de parar não gravado ainda vai para a fila (a transferência não depende de haver mensagem).
    const moved = stopFailed && wantsTeam !== null && ((await toTeam()) || (await toTeam()));
    if (moved) await upsertV2ConversationState({ organizationId: a.orgId, conversationId: a.conversationId, agentId: a.agent.configId, stage: "active", owner: "pessoa", versionId: a.versionId });
    await log(undefined, moved, "no_reply_generated");
    // Ação feita não basta: só vale como resposta a que fala com o cliente ou entrega a conversa à equipe. Do contrário, nota + mensagem reserva.
    return moved || done.some((r) => r.ok && COVERS_SILENCE.has(r.action.type)) ? { handoff: moved, closed: false } : runGatewayFallback(a, "no_reply_generated");
  }
  if (!(await a.ownsTurn())) { await log(undefined, false, "turn_lost"); return { handoff: false, closed: false }; }
  let s = await send(reply);
  if (!s.sent && s.reason === "near_duplicate") {
    const other = await honest(await redo(reply, "Essa mensagem repete a anterior e não foi enviada. Responda ao que a pessoa acabou de dizer, com outra abordagem.")).then((t) => (t ? checked(t) : ""));
    if (other && (await a.ownsTurn())) { reply = other; s = await send(reply); }
  }
  if (s.sent) progress.sent = reply;
  // Transferência depois da resposta; pedido de parar NÃO gravado vai para a fila mesmo sem resposta enviada. Só se ninguém assumiu a conversa nesse meio-tempo.
  const handoff = wantsTeam !== null && (s.sent || stopFailed) && ((await toTeam()) || (await toTeam()));
  await upsertV2ConversationState({ organizationId: a.orgId, conversationId: a.conversationId, agentId: a.agent.configId, stage: "active", owner: handoff || a.queued ? "pessoa" : "agente", versionId: a.versionId });
  await log(s.sent ? reply : undefined, handoff, s.sent ? (wantsTeam !== null && !handoff ? "handoff_failed" : undefined) : `not_sent:${s.reason ?? "?"}`);
  // Não saiu e nada explica o silêncio (repetição, trava, falha de envio): a equipe é avisada e sai a mensagem reserva, sem chamada nova ao modelo.
  if (!s.sent && !QUIET_SEND_REASONS.has(s.reason ?? "")) return { ...(await runGatewayFallback(a, `not_sent_${s.reason ?? "unknown"}`, { noMessage: NOTE_ONLY_SEND_REASONS.has(s.reason ?? "") })), handoff };
  return { sentReply: s.sent ? reply : undefined, handoff, closed: false };
}
