/**
 * Decisão central de envio ao contato bloqueado (PR 421).
 *
 * Uma decisão só, na ÚLTIMA etapa antes do provedor, igual para pessoa, IA,
 * automação e API: o ator nunca é entrada. A decisão olha FINALIDADE (origem
 * aberta por código do sistema), CONTEÚDO (modelo e categoria, texto livre,
 * reação) e CONTEXTO (fatos lidos do banco). Nada vem do que o emissor declara.
 *
 * Regras do dono (11/12/2026):
 * - Resposta a mensagem iniciada pelo cliente continua permitida, inclusive por
 *   IA, automação pertinente ou atendente. Não revoga o bloqueio.
 * - Modelo MARKETING ou categoria desconhecida: respeita o bloqueio.
 * - UTILITY: só passa como operacional com vínculo ATUAL verificado no banco
 *   (pedido do próprio cliente em execução, L2). Mensagem comum do cliente depois
 *   do bloqueio ("ok") NÃO cria vínculo nem libera envio por prazo (decisão do dono,
 *   12/12): só vale como contexto de RESPOSTA, na mesma conversa e na janela. A
 *   categoria, sozinha, não autoriza e o status de negócio ganho NÃO é vínculo
 *   (decisão do dono, 11/12).
 * - AUTHENTICATION: só com processo de autenticação do sistema. Esse processo
 *   não existe hoje (nenhum envio de modelo AUTH ao contato); fica comercial.
 * - Campanha e qualquer disparo em massa: sempre comercial.
 * - Sem prova da finalidade operacional: bloqueio. Consulta que falha NÃO é
 *   ausência de bloqueio: o envio proativo é retido (`read_failed`).
 * - Sem identificador do contato no escopo, a decisão resolve pelo DESTINO real
 *   do payload (telefone, BSUID, PSID/IGSID, e-mail, visitante).
 */
import { CONTACT_OPTED_OUT_MESSAGE } from "@/lib/contact-optout-config";
import { getLogger } from "@/lib/logger";
import {
  prismaFactsReader,
  type OperationalLink,
  type OptOutHit,
  type OutboundDestination,
  type OutboundFactsReader,
} from "@/lib/outbound-facts";
import {
  checkProactiveSend,
  currentProactiveSendScope,
  effectiveScopeFloor,
  NON_CONTACT_ORIGINS,
  ProactiveSendHeldError,
  type ProactiveChokePoint,
  type ProactiveOrigin,
  type ProactiveSendScope,
} from "@/lib/proactive-send-guard";
import { getOrgIdOrNull } from "@/lib/request-context";

const log = getLogger("outbound-decision");

export type TemplateCategory = "MARKETING" | "UTILITY" | "AUTHENTICATION" | "UNKNOWN";

/** Finalidade: vem da origem do escopo, que só código do sistema abre. */
export type OutboundPurpose = "resposta_possivel" | "proativa" | "massa";

export type OutboundContent =
  | { kind: "nao_comunicacao" }
  | { kind: "livre" }
  /** Categoria lida no servidor, sob demanda (só se houver bloqueio ativo). */
  | { kind: "modelo"; category: () => Promise<TemplateCategory> };

export type OutboundClass = "RESPOSTA" | "OPERACIONAL" | "PROATIVA" | "NAO_COMUNICACAO";

export type ClassifyFacts = {
  purpose: OutboundPurpose;
  content: { kind: "nao_comunicacao" } | { kind: "livre" } | { kind: "modelo"; category: TemplateCategory };
  /** Existe inbound do cliente na janela, na conversa ativa, no mesmo canal. */
  replyContext: boolean;
  /** Vínculo estruturado verificado no banco com o contato e a organização. */
  operationalLink: boolean;
  /** Envio vindo de um processo de autenticação do próprio sistema. Hoje nenhum existe. */
  authenticationProcess: boolean;
};

/**
 * Classificador PURO. O ator não é entrada (o tipo não tem o campo).
 * Toda combinação devolve uma classe.
 */
export function classifyOutbound(f: ClassifyFacts): OutboundClass {
  if (f.content.kind === "nao_comunicacao") return "NAO_COMUNICACAO";
  if (f.purpose === "massa") return "PROATIVA";
  if (f.content.kind === "modelo") {
    switch (f.content.category) {
      case "UTILITY":
        if (f.purpose === "resposta_possivel" && f.replyContext) return "RESPOSTA";
        return f.operationalLink ? "OPERACIONAL" : "PROATIVA";
      case "AUTHENTICATION":
        return f.authenticationProcess ? "OPERACIONAL" : "PROATIVA";
      default:
        // MARKETING ou desconhecida: comercial, mesmo no contexto de resposta.
        return "PROATIVA";
    }
  }
  return f.purpose === "resposta_possivel" && f.replyContext ? "RESPOSTA" : "PROATIVA";
}

/**
 * Finalidade a partir do escopo: a MAIS RESTRITIVA da cadeia de escopos (o interno nunca afrouxa o
 * externo). Sem escopo = envio que pode ser resposta (pessoa no inbox, IA no turno).
 * Agenda "scheduled" só vira resposta possível depois de verificado o pedido (L2, na decisão).
 * API: resposta possível só se a rota declarou resposta individual a uma conversa.
 */
export function purposeFromScope(scope: ProactiveSendScope | undefined): OutboundPurpose {
  if (!scope) return "resposta_possivel";
  switch (effectiveScopeFloor(scope)) {
    case "massa":
      return "massa";
    case "proativa":
      return "proativa";
    default:
      return "resposta_possivel";
  }
}

export type OutboundVerdict =
  | { verdict: "pass"; reason: "sem_bloqueio" | "nao_comunicacao" | "nao_contato" | "classificado"; klass?: OutboundClass; link?: OperationalLink }
  | { verdict: "block"; reason: "contact_opted_out"; klass: "PROATIVA"; hit: OptOutHit | null }
  | { verdict: "hold"; reason: "read_failed" | "no_org"; klass?: OutboundClass };

export type OutboundInput = {
  point: ProactiveChokePoint | "manual";
  destination: OutboundDestination;
  content: OutboundContent;
  /** Destino que não é contato: grupo, e-mail transacional a usuário do sistema. */
  nonContact?: boolean;
  /** Organização conhecida pelo ponto (Baileys: a da sessão). */
  organizationId?: string | null;
  /** Canal de saída conhecido pelo ponto (Baileys: o da sessão). */
  channelId?: string | null;
  /** Dono do canal, só consultado se faltarem escopo e contexto. */
  resolveChannel?: () => Promise<{ organizationId: string | null; channelId: string | null } | null>;
  /** Caixa de e-mail de saída (contexto de e-mail). */
  mailbox?: string | null;
  scope?: ProactiveSendScope;
  now?: Date;
};

export type DecideDeps = { reader?: OutboundFactsReader };

let testReader: OutboundFactsReader | null = null;
/** Só para teste: troca o leitor de fatos (banco em memória). `null` restaura. */
export function __setOutboundFactsReaderForTest(reader: OutboundFactsReader | null): void {
  testReader = reader;
}
function readerOf(deps?: DecideDeps): OutboundFactsReader {
  return deps?.reader ?? testReader ?? prismaFactsReader;
}

function countMetric(scope: string, kind: string): void {
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope, kind }))
    .catch(() => undefined);
}

function noteDecision(input: OutboundInput, klass: string, purpose: OutboundPurpose): void {
  countMetric("outbound.decision", `${klass}:${input.point}:${purpose}`);
}

/**
 * Decide um envio. Nunca lança: erro de leitura vira `hold`/`read_failed` para
 * o que é proativo. Não aplica o kill switch (isso é de `assertOutboundAllowed`).
 */
export async function decideOutbound(input: OutboundInput, deps?: DecideDeps): Promise<OutboundVerdict> {
  const reader = readerOf(deps);
  const scope = input.scope;
  const purpose = purposeFromScope(scope);
  const now = input.now ?? new Date();

  if (input.content.kind === "nao_comunicacao") {
    noteDecision(input, "NAO_COMUNICACAO", purpose);
    return { verdict: "pass", reason: "nao_comunicacao", klass: "NAO_COMUNICACAO" };
  }
  if (input.nonContact) {
    noteDecision(input, "NAO_CONTATO", purpose);
    return { verdict: "pass", reason: "nao_contato" };
  }

  // Organização: escopo, depois contexto, depois o dono do canal.
  let organizationId = scope?.organizationId ?? getOrgIdOrNull() ?? input.organizationId ?? null;
  let channelId = input.channelId ?? null;
  if ((!organizationId || !channelId) && input.resolveChannel) {
    try {
      const ch = await input.resolveChannel();
      organizationId = organizationId ?? ch?.organizationId ?? null;
      channelId = channelId ?? ch?.channelId ?? null;
    } catch {
      /* sem canal resolvível: segue com o que tem */
    }
  }

  // O contato do escopo é só mais um sinal, e só de quem envia AO contato: aviso a gestor, grupo e
  // encaminhamento não o carregam (o contato do negócio os motivou, não os recebe). O destino real decide.
  const scopeContactId = scope && !NON_CONTACT_ORIGINS.has(scope.origin) ? scope.contactId ?? null : null;
  const destination: OutboundDestination = { ...input.destination, contactId: input.destination.contactId ?? scopeContactId };

  let lookup: Awaited<ReturnType<OutboundFactsReader["lookupOptOuts"]>>;
  if (!organizationId) {
    lookup = { state: "INDISPONIVEL", cause: "no_org" };
  } else {
    lookup = await reader.lookupOptOuts({ organizationId, destination });
  }

  if (lookup.state === "NENHUM") {
    noteDecision(input, "SEM_BLOQUEIO", purpose);
    return { verdict: "pass", reason: "sem_bloqueio" };
  }

  if (lookup.state !== "ATIVO") {
    log.warn({ point: input.point, cause: lookup.cause }, "[outbound-decision] consulta do bloqueio indisponível: classifica sem a preferência");
    countMetric("outbound.optout_lookup_unavailable", `${input.point}:${lookup.cause}`);
  }

  const hits = lookup.state === "ATIVO" ? lookup.hits : [];
  const optedOutAt = hits.length ? new Date(Math.max(...hits.map((h) => h.optedOutAt.getTime()))) : null;

  // Fatos sob demanda. Falha de leitura = fato não comprovado.
  let replyContext = false;
  let operationalLink = false;
  let link: OperationalLink | undefined;
  let factsFailed = lookup.state === "INDISPONIVEL";
  let category: TemplateCategory = "UNKNOWN";
  if (input.content.kind === "modelo") {
    try {
      category = await input.content.category();
    } catch {
      category = "UNKNOWN";
    }
  }
  const content: ClassifyFacts["content"] = input.content.kind === "modelo" ? { kind: "modelo", category } : { kind: "livre" };

  let classified: OutboundClass = "PROATIVA";
  if (organizationId && purpose !== "massa") {
    let contactIds: string[] = [];
    try {
      contactIds = await reader.resolveContactIds({ organizationId, destination, seed: hits.map((h) => h.contactId) });
    } catch {
      factsFailed = true;
    }
    // Pedido do cliente na cadeia (agenda "scheduled"): só é resposta se foi verificado (L2).
    let effectivePurpose = purpose;
    if (scope?.requestRef) {
      let l2: OperationalLink | null = null;
      try {
        l2 = await reader.findOperationalLink({
          organizationId, contactIds, channelId, optedOutAt, now, requestId: scope.requestRef.id,
        });
      } catch {
        factsFailed = true;
      }
      if (l2 !== "L2_pedido_do_cliente") effectivePurpose = "proativa";
    }
    // API individual: o contexto é o da conversa que a rota declarou, e o contato dela tem de ser o
    // bloqueado (mesma organização, contato, conversa e canal). Sem isso (contato não resolvido,
    // conversa de outro contato, canal ausente), não é resposta.
    const apiConversationId = scope?.apiReply?.conversationId ?? null;
    const replyContactIds = apiConversationId ? contactIds.filter((id) => hits.some((h) => h.contactId === id)) : contactIds;
    if (effectivePurpose === "resposta_possivel" && replyContactIds.length) {
      try {
        replyContext = await reader.hasReplyContext({
          organizationId, contactIds: replyContactIds, channelId, mailbox: input.mailbox ?? null, now, conversationId: apiConversationId,
        });
      } catch {
        factsFailed = true;
      }
    }
    // O vínculo só é lido para modelo UTILITY sem contexto de resposta (o resto não depende dele).
    if (content.kind === "modelo" && content.category === "UTILITY" && !replyContext && contactIds.length) {
      try {
        const found = await reader.findOperationalLink({
          organizationId, contactIds, channelId, optedOutAt, now,
          requestId: scope?.requestRef?.id ?? null,
        });
        operationalLink = found !== null;
        link = found ?? undefined;
      } catch {
        factsFailed = true;
      }
    }
    classified = classifyOutbound({
      purpose: effectivePurpose, content, replyContext, operationalLink, authenticationProcess: false,
    });
  } else {
    classified = classifyOutbound({ purpose, content, replyContext: false, operationalLink: false, authenticationProcess: false });
  }

  noteDecision(input, classified, purpose);
  if (classified === "RESPOSTA" || classified === "OPERACIONAL" || classified === "NAO_COMUNICACAO") {
    return { verdict: "pass", reason: "classificado", klass: classified, ...(link ? { link } : {}) };
  }
  // PROATIVA
  if (lookup.state === "INDISPONIVEL" || (!organizationId && lookup.state !== "ATIVO")) {
    countMetric("proactive.contact_optout_held", `${scope?.origin ?? input.point}`);
    return { verdict: "hold", reason: organizationId ? "read_failed" : "no_org", klass: classified };
  }
  if (factsFailed) {
    // A preferência existe e um fato de que o envio dependia não pôde ser lido: retém, não decide.
    countMetric("proactive.contact_optout_held", `${scope?.origin ?? input.point}`);
    return { verdict: "hold", reason: "read_failed", klass: classified };
  }
  countMetric("proactive.contact_optout_block", `${scope?.origin ?? input.point}`);
  return { verdict: "block", reason: "contact_opted_out", klass: "PROATIVA", hit: hits[0] ?? null };
}

/** Rótulo de origem para erro e métrica quando não há escopo. */
export function originLabel(scope: ProactiveSendScope | undefined): ProactiveOrigin {
  return scope?.origin ?? "unscoped_send";
}

/**
 * Última etapa obrigatória antes do provedor. Kill switch (como hoje, só com
 * escopo) e, para TODO envio, a decisão do bloqueio por contato.
 * Lança `ProactiveSendHeldError` (retém) ou `OutboundGuardBlockedError`
 * (`contact_opted_out`, terminal).
 */
export async function assertOutboundAllowed(input: Omit<OutboundInput, "scope">, deps?: DecideDeps): Promise<void> {
  const scope = currentProactiveSendScope();
  if (scope) {
    const organizationId = scope.organizationId ?? getOrgIdOrNull();
    const d = await checkProactiveSend({ organizationId, origin: scope.origin });
    if (!d.allowed) {
      log.info({ origin: scope.origin, point: input.point, reason: d.reason }, "[proactive-guard] bloqueado no ponto de estrangulamento");
      throw new ProactiveSendHeldError(scope.origin, d.reason);
    }
  }
  const v = await decideOutbound({ ...input, scope }, deps);
  const origin = originLabel(scope);
  if (v.verdict === "hold") throw new ProactiveSendHeldError(origin, v.reason === "no_org" ? "no_org" : "read_failed");
  if (v.verdict === "block") {
    const { OutboundGuardBlockedError } = await import("@/lib/outbound-guard");
    const since = v.hit?.optedOutAt ? ` desde ${v.hit.optedOutAt.toISOString().slice(0, 10)}` : "";
    throw new OutboundGuardBlockedError(
      "contact_opted_out",
      origin,
      `${CONTACT_OPTED_OUT_MESSAGE} Origem do envio: ${origin}; origem do pedido: ${v.hit?.source ?? "?"}${since}.`,
    );
  }
  if (scope) {
    const counts: Array<[string, string]> = [["proactive.provider_call", `${input.point}:${scope.origin}`]];
    void import("@/lib/metrics")
      .then(({ metrics }) => counts.forEach(([s, k]) => metrics.errors.inc({ scope: s, kind: k })))
      .catch(() => undefined);
  }
}

export type PrecheckResult =
  | { ok: true }
  | { ok: false; status: 409; code: "CONTACT_OPTED_OUT"; message: string }
  | { ok: false; status: 423; code: "PROACTIVE_SENDS_STOPPED"; message: string };

/**
 * Pré-checagem de rota (pessoa na tela, API): a MESMA decisão, antes de gravar
 * a bolha. Devolve os códigos que as rotas já usam (409 / 423).
 */
export async function precheckOutbound(input: Omit<OutboundInput, "scope">, deps?: DecideDeps): Promise<PrecheckResult> {
  try {
    await assertOutboundAllowed(input, deps);
    return { ok: true };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const reason = (err as { reason?: unknown } | null)?.reason;
    if (code === "OUTBOUND_GUARD_BLOCKED" && reason === "contact_opted_out") {
      return { ok: false, status: 409, code: "CONTACT_OPTED_OUT", message: CONTACT_OPTED_OUT_MESSAGE };
    }
    if (code === "PROACTIVE_SENDS_STOPPED") {
      return { ok: false, status: 423, code: "PROACTIVE_SENDS_STOPPED", message: (err as Error).message };
    }
    throw err;
  }
}
