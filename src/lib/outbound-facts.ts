/**
 * Fatos que a decisão central de envio (`outbound-decision`) lê do banco.
 *
 * Tudo aqui é leitura direta (`prismaBase`, organização explícita em cada
 * consulta), sem cache de decisão, sem texto livre e sem inferência por
 * conteúdo. Erro de leitura NUNCA vira "sem registro": a consulta do bloqueio
 * devolve `INDISPONIVEL` e as demais lançam (quem chama trata como não
 * comprovado = comercial).
 *
 * O leitor é uma interface para o teste trocar por um banco em memória; a
 * implementação de produção é `prismaFactsReader`.
 */
import { prismaBase } from "@/lib/prisma-base";
import { SESSION_WINDOW_MS, parseSessionResetAt } from "@/lib/channel-session-window";
import { phoneMatchVariants } from "@/lib/phone";
import { isOptOut } from "@/services/ai-v2/agenda";

/** Destino real do envio (o que vai no payload do provedor), nunca o que o emissor declara. */
export type OutboundDestination = {
  /** Contato conhecido pela origem (escopo ou rota). É só mais um sinal. */
  contactId?: string | null;
  phones?: Array<string | null | undefined>;
  emails?: Array<string | null | undefined>;
  /** BSUID do WhatsApp (US.xxx). */
  bsuid?: string | null;
  /** PSID do Messenger ou IGSID do Instagram. */
  psid?: string | null;
  /** JID do WhatsApp (Baileys). */
  jid?: string | null;
  /** Visitante do webchat (= WebchatSession.id). */
  visitorId?: string | null;
  /**
   * Conversa do próprio envio, quando o ponto a conhece (job do Baileys). Só serve para IDENTIFICAR o
   * contato de um LID; o contexto de resposta continua preso ao canal de saída.
   */
  conversationId?: string | null;
};

export type OptOutHit = { contactId: string; optedOutAt: Date; source: string | null };

/** Tri-estado: ausência comprovada, bloqueio ativo ou consulta que falhou. */
export type OptOutLookup =
  | { state: "NENHUM" }
  | { state: "ATIVO"; hits: OptOutHit[] }
  | { state: "INDISPONIVEL"; cause: string };

export type ReplyContextQuery = {
  organizationId: string;
  contactIds: string[];
  /** Canal de saída. Sem ele (e-mail) o contexto é a caixa. */
  channelId: string | null;
  mailbox?: string | null;
  now: Date;
  /** Resposta individual por API: só vale mensagem do cliente NESTA conversa (ativa, do mesmo canal). */
  conversationId?: string | null;
};

export type LinkQuery = {
  organizationId: string;
  contactIds: string[];
  channelId: string | null;
  /** Hora do bloqueio ativo mais recente. Sem ela, L3 não é provável (nada prova que a mensagem é posterior). */
  optedOutAt: Date | null;
  now: Date;
};

/**
 * Vínculo ATUAL e verificável com uma necessidade real do cliente. Negócio ganho NÃO é vínculo
 * (decisão do dono, 11/12: o status de ganho não comprova serviço ativo).
 */
export type OperationalLink = "L2_pedido_do_cliente" | "L3_atendimento_aberto";

/**
 * Parâmetros dos vínculos. Constantes de código: só podem ser estreitadas por uma mudança revisada.
 * O prazo do L3 é PROPOSTO (a confirmar pelo dono), num único parâmetro.
 */
export const OPERATIONAL_LINK_PARAMS = {
  /** L3 (PROPOSTO): mensagem do cliente POSTERIOR ao bloqueio, na conversa ativa, no máximo há N dias. */
  openServiceMaxAgeMs: 7 * 24 * 3_600_000,
  /**
   * L3: quantas mensagens do cliente (as mais recentes do prazo, posteriores ao bloqueio) o leitor
   * examina em memória à procura da mais recente COM TEXTO LEGÍVEL (mídia e vazio são ignorados).
   * Poucas de propósito: sem nenhuma legível entre elas, não há vínculo (erra para o lado de barrar).
   */
  openServiceMaxCandidates: 20,
  /** L2: inbound do cliente nas 24 h anteriores à criação do pedido. */
  requestInboundWindowMs: SESSION_WINDOW_MS,
} as const;

export interface OutboundFactsReader {
  /**
   * Nunca lança: erro = INDISPONIVEL. Identificador que o leitor não sabe resolver (JID LID sem
   * conversa correspondente na organização, domínio de JID desconhecido) também é INDISPONIVEL,
   * nunca NENHUM. O LID identifica o contato pela conversa do envio (`destination.conversationId`)
   * ou por qualquer conversa da MESMA organização com aquele `waJid` (qualquer canal).
   */
  lookupOptOuts(q: { organizationId: string; destination: OutboundDestination }): Promise<OptOutLookup>;
  /** Contatos da organização que o destino resolve (inclui duplicados). Lança se a leitura falhar. */
  resolveContactIds(q: { organizationId: string; destination: OutboundDestination; seed: string[] }): Promise<string[]>;
  /** Existe inbound do cliente que torna o envio uma resposta? Lança se a leitura falhar. */
  hasReplyContext(q: ReplyContextQuery): Promise<boolean>;
  /** Vínculo estruturado e existente com uma necessidade real do cliente. Lança se a leitura falhar. */
  findOperationalLink(q: LinkQuery & { requestId?: string | null }): Promise<OperationalLink | null>;
}

/**
 * Pedido de parar de receber mensagens: o MESMO detector do gancho de mensagem recebida
 * (`noteInboundForOptOut`) e da captura pela IA, com os termos padrão. Só texto em memória.
 */
export function isStopRequestText(text: string | null | undefined): boolean {
  return isOptOut(text, undefined);
}

/** Texto que é só marcador de mídia gravado no lugar do conteúdo ("[áudio]", "[imagem]"): nada a ler. */
const MEDIA_PLACEHOLDER = /^\[[^\]\n]{1,40}\]$/;

/** Texto legível da mensagem do cliente; vazio, só marcador de mídia ou valor que não é texto = null. */
export function legibleClientText(content: unknown): string | null {
  if (typeof content !== "string") return null;
  const text = content.trim();
  if (!text || MEDIA_PLACEHOLDER.test(text)) return null;
  return text;
}

/**
 * Termos de parar PRÓPRIOS dos agentes de IA (`autoSend.optOutTerms`) nas configurações dadas (publicada
 * e rascunho de cada agente). Configuração ausente (null) ou sem a chave = sem termos próprios. Forma
 * inesperada (não objeto, lista que não é lista) LANÇA: configuração que não se consegue ler não é
 * "sem termos" (não presumir). Só em memória: o conteúdo dos termos nunca vai para log nem métrica.
 */
export function stopTermsOfAgentConfigs(configs: unknown[]): string[] {
  const out: string[] = [];
  const asRecord = (v: unknown): Record<string, unknown> | null => {
    if (v == null) return null;
    if (typeof v !== "object" || Array.isArray(v)) throw new Error("config_ilegivel");
    return v as Record<string, unknown>;
  };
  for (const cfg of configs) {
    const auto = asRecord(asRecord(cfg)?.autoSend);
    const terms = auto?.optOutTerms;
    if (terms == null) continue;
    if (!Array.isArray(terms)) throw new Error("config_ilegivel");
    for (const t of terms) if (typeof t === "string" && t.trim()) out.push(t);
  }
  return out;
}

/**
 * Pedido de parar para o vínculo L3: termos PADRÃO ou termos próprios de qualquer agente da organização
 * (união). A lista própria SUBSTITUI a padrão na captura (`isOptOut`), por isso a união é feita aqui.
 */
export function isStopRequestWithAgentTerms(text: string, agentTerms: string[]): boolean {
  return isStopRequestText(text) || (agentTerms.length > 0 && isOptOut(text, agentTerms));
}

/**
 * L3 pela manifestação MAIS RECENTE do cliente: `contents` são as mensagens do cliente posteriores ao
 * bloqueio, dentro do prazo, da MAIS NOVA para a mais antiga. Mensagens sem texto legível são ignoradas;
 * o vínculo existe só se a mais recente legível NÃO é pedido de parar. Sem nenhuma legível, ou se a
 * configuração dos agentes não puder ser lida (`loadAgentTerms` lança), ou se o detector falhar = false
 * (não presumir). A configuração só é lida depois de achar uma mensagem legível. Nada é logado.
 */
export async function latestClientMessageOpensService(contents: unknown[], loadAgentTerms: () => Promise<string[]>): Promise<boolean> {
  let latest: string | null = null;
  for (const c of contents) {
    latest = legibleClientText(c);
    if (latest !== null) break;
  }
  if (latest === null) return false;
  try {
    return !isStopRequestWithAgentTerms(latest, await loadAgentTerms());
  } catch {
    return false;
  }
}

function digitsSuffix8(raw: string | null | undefined): string {
  const d = (raw ?? "").replace(/\D/g, "");
  return d.length >= 8 ? d.slice(-8) : "";
}

/**
 * Tipo do JID do WhatsApp (Baileys). Telefone (`@s.whatsapp.net`, `@c.us`) o adaptador já traduz em
 * telefone; grupo não é contato; LID só se resolve pela conversa; qualquer outro domínio não se resolve.
 */
export type JidKind = "phone" | "lid" | "group" | "other";
export function classifyJid(jid: string | null | undefined): JidKind | null {
  const j = (jid ?? "").trim().toLowerCase();
  if (!j) return null;
  const at = j.lastIndexOf("@");
  if (at < 0) return "other";
  const domain = j.slice(at + 1);
  if (domain === "s.whatsapp.net" || domain === "c.us") return "phone";
  if (domain === "lid" || domain === "hosted.lid") return "lid";
  if (domain === "g.us") return "group";
  return "other";
}

function clean(v: string | null | undefined): string {
  return (v ?? "").trim();
}

function sinks(destination: OutboundDestination) {
  const phones = (destination.phones ?? []).map(clean).filter(Boolean);
  const emails = [...new Set((destination.emails ?? []).map((e) => clean(e).toLowerCase()).filter(Boolean))];
  return {
    contactId: clean(destination.contactId),
    phones,
    suffixes: [...new Set(phones.map(digitsSuffix8).filter(Boolean))],
    emails,
    bsuid: clean(destination.bsuid),
    psid: clean(destination.psid),
    jid: clean(destination.jid),
    visitorId: clean(destination.visitorId),
    conversationId: clean(destination.conversationId),
  };
}

/** JID que só se resolve por mapeamento (LID ou domínio desconhecido): sem ele, o leitor não sabe quem é. */
function jidNeedsMapping(s: ReturnType<typeof sinks>): boolean {
  const k = classifyJid(s.jid);
  return k === "lid" || k === "other";
}

/**
 * Contatos de um JID que não é telefone, para IDENTIFICAR quem é o destinatário (nunca para provar
 * contexto de resposta, que continua preso ao canal de saída). LID: o contato da conversa do próprio
 * envio (`conversationId`, da mesma organização) E o de qualquer conversa da MESMA organização que
 * guarde o JID em `conversations.waJid`, de qualquer canal (o canal de saída pode ter sido trocado e
 * o LID é o do canal de origem). Mais de um contato casando: todos entram (basta um com bloqueio
 * ativo). Qualquer JID: também o contato que o guarda em `whatsappJid`. Outra organização nunca
 * entra. Vazio = não resolvido.
 */
async function resolveJidContacts(db: FactsDb, organizationId: string, jid: string, conversationId: string): Promise<string[]> {
  const ids = new Set<string>();
  if (conversationId) {
    const own = await db.conversation.findFirst({ where: { id: conversationId, organizationId }, select: { contactId: true } });
    if (own) ids.add(own.contactId);
  }
  const convs = await db.conversation.findMany({ where: { organizationId, waJid: jid }, select: { contactId: true }, take: 50 });
  for (const c of convs) ids.add(c.contactId);
  const contacts = await db.contact.findMany({ where: { organizationId, whatsappJid: jid }, select: { id: true }, take: 50 });
  for (const c of contacts) ids.add(c.id);
  return [...ids];
}

/** Só o contactId, sem nenhum outro sinal? Então a consulta indexada por contato basta. */
function onlyContactId(s: ReturnType<typeof sinks>): boolean {
  return Boolean(s.contactId) && !s.phones.length && !s.emails.length && !s.bsuid && !s.psid && !s.jid && !s.visitorId;
}

type RawOptOutRow = {
  contactId: string;
  optedOutAt: Date;
  source: string | null;
  phone: string | null;
  email: string | null;
  bsuid: string | null;
  psid: string | null;
  igsid: string | null;
  jid: string | null;
  visitorId: string | null;
};

/** O telefone do contato casa com o do destino? Sufixo de 8 dígitos no SQL; aqui a confirmação (DDD e 9º dígito). */
export function phonesConfirm(contactPhone: string | null | undefined, destinationPhones: string[]): boolean {
  const mine = new Set(phoneMatchVariants(contactPhone));
  if (!mine.size) return false;
  return destinationPhones.some((p) => phoneMatchVariants(p).some((v) => mine.has(v)));
}

/** Cliente mínimo que a leitura usa (o `prismaBase`, ou um cliente de teste apontado para outro schema). */
type FactsDb = typeof prismaBase;

/** Leitura real sobre o banco `db`. Os testes de integração a apontam para schemas quebrados de propósito. */
export function createPrismaFactsReader(db: FactsDb): OutboundFactsReader {
  return {
    async lookupOptOuts({ organizationId, destination }) {
      try {
        const s = sinks(destination);
        if (onlyContactId(s)) {
          const rows = await db.contactProactiveOptOut.findMany({
            where: { organizationId, contactId: s.contactId, active: true },
            select: { contactId: true, optedOutAt: true, source: true },
          });
          return rows.length ? { state: "ATIVO", hits: rows } : { state: "NENHUM" };
        }
        if (!s.contactId && !s.suffixes.length && !s.emails.length && !s.bsuid && !s.psid && !s.jid && !s.visitorId) {
          // Sem nenhum identificador do destino: não há como comprovar ausência.
          return { state: "INDISPONIVEL", cause: "sem_identificador" };
        }
        // JID que só se resolve por mapeamento (LID): o contato vem da conversa do envio ou da organização.
        const mapped = jidNeedsMapping(s) ? await resolveJidContacts(db, organizationId, s.jid, s.conversationId) : [];
        const unresolvedJid = jidNeedsMapping(s) && mapped.length === 0;
        // Parte de `contact_proactive_optouts` (índice org+active, tabela pequena) e
        // junta o contato pela chave primária: o custo não cresce com a base de contatos.
        // raw-sql-revisado: leitura parametrizada, sempre filtrada por o."organizationId"; o contato juntado é o do próprio registro (mesma org); só lê.
        const rows = await db.$queryRaw<RawOptOutRow[]>`
          SELECT o."contactId" AS "contactId", o."optedOutAt" AS "optedOutAt", o."source" AS "source",
                 c."phone" AS "phone", c."email" AS "email", c."whatsapp_bsuid" AS "bsuid",
                 c."messenger_psid" AS "psid", c."instagram_igsid" AS "igsid",
                 c."whatsappJid" AS "jid", c."webchat_visitor_id" AS "visitorId"
            FROM "contact_proactive_optouts" o
            JOIN "contacts" c ON c."id" = o."contactId"
           WHERE o."organizationId" = ${organizationId}
             AND o."active" = true
             AND (
               o."contactId" = ${s.contactId}
               OR (cardinality(${mapped}::text[]) > 0 AND o."contactId" = ANY(${mapped}::text[]))
               OR (cardinality(${s.suffixes}::text[]) > 0
                   AND right(regexp_replace(coalesce(c."phone", ''), '\\D', '', 'g'), 8) = ANY(${s.suffixes}::text[]))
               OR (cardinality(${s.emails}::text[]) > 0 AND lower(c."email") = ANY(${s.emails}::text[]))
               OR (${s.bsuid} <> '' AND c."whatsapp_bsuid" = ${s.bsuid})
               OR (${s.psid} <> '' AND (c."messenger_psid" = ${s.psid} OR c."instagram_igsid" = ${s.psid}))
               OR (${s.jid} <> '' AND c."whatsappJid" = ${s.jid})
               OR (${s.visitorId} <> '' AND c."webchat_visitor_id" = ${s.visitorId})
             )`;
        const hits: OptOutHit[] = [];
        for (const r of rows) {
          const byId =
            (s.contactId && r.contactId === s.contactId) ||
            mapped.includes(r.contactId) ||
            (s.emails.length > 0 && !!r.email && s.emails.includes(r.email.toLowerCase())) ||
            (s.bsuid && r.bsuid === s.bsuid) ||
            (s.psid && (r.psid === s.psid || r.igsid === s.psid)) ||
            (s.jid && r.jid === s.jid) ||
            (s.visitorId && r.visitorId === s.visitorId);
          // Sufixo igual não basta: outro DDD tem os mesmos 8 últimos dígitos.
          if (byId || phonesConfirm(r.phone, s.phones)) hits.push({ contactId: r.contactId, optedOutAt: r.optedOutAt, source: r.source });
        }
        if (hits.length) return { state: "ATIVO", hits };
        // Sem bloqueio achado, mas o destino (LID) não foi resolvido: não é ausência comprovada.
        if (unresolvedJid) return { state: "INDISPONIVEL", cause: "jid_nao_resolvido" };
        return { state: "NENHUM" };
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        return { state: "INDISPONIVEL", cause: typeof code === "string" ? code : "erro_de_leitura" };
      }
    },
  
    async resolveContactIds({ organizationId, destination, seed }) {
      const s = sinks(destination);
      const variants = [...new Set(s.phones.flatMap((p) => phoneMatchVariants(p)))];
      const or: Array<Record<string, unknown>> = [];
      if (variants.length) or.push({ phone: { in: variants } });
      if (s.emails.length) or.push({ email: { in: s.emails, mode: "insensitive" } });
      if (s.bsuid) or.push({ whatsappBsuid: s.bsuid });
      if (s.psid) or.push({ messengerPsid: s.psid }, { instagramIgsid: s.psid });
      if (s.jid) or.push({ whatsappJid: s.jid });
      if (s.visitorId) or.push({ webchatVisitorId: s.visitorId });
      const ids = new Set(seed);
      if (s.contactId) ids.add(s.contactId);
      if (jidNeedsMapping(s)) for (const id of await resolveJidContacts(db, organizationId, s.jid, s.conversationId)) ids.add(id);
      if (or.length) {
        const rows = await db.contact.findMany({ where: { organizationId, OR: or as never }, select: { id: true }, take: 50 });
        for (const r of rows) ids.add(r.id);
      }
      return [...ids];
    },
  
    async hasReplyContext({ organizationId, contactIds, channelId, mailbox, now, conversationId }) {
      if (!contactIds.length) return false;
      // Resposta declarada a uma conversa: sem canal de saída conhecido não há como provar o mesmo canal.
      if (conversationId && !channelId) return false;
      let since = new Date(now.getTime() - SESSION_WINDOW_MS);
      if (channelId) {
        const ch = await db.channel.findFirst({ where: { id: channelId, organizationId }, select: { config: true } });
        const reset = parseSessionResetAt(ch?.config);
        if (reset && reset.getTime() > since.getTime()) since = reset;
      }
      if (mailbox) {
        const mail = await db.email.findFirst({
          where: {
            organizationId,
            folder: "INBOX",
            contactId: { in: contactIds },
            receivedAt: { gte: since },
            account: { email: { equals: mailbox, mode: "insensitive" } },
          },
          select: { id: true },
        });
        return mail !== null;
      }
      const inbound = await db.message.findFirst({
        where: {
          organizationId,
          direction: "in",
          isPrivate: false,
          createdAt: { gte: since },
          ...(conversationId ? { conversationId } : {}),
          ...(channelId ? { OR: [{ channelId }, { channelId: null }] } : {}),
          conversation: { is: { organizationId, contactId: { in: contactIds }, status: { not: "RESOLVED" }, ...(channelId ? { channelId } : {}) } },
        },
        select: { id: true },
      });
      if (inbound) return true;
      // Ligação recebida na janela, em conversa ativa do mesmo contato.
      const call = await db.whatsappCallEvent.findFirst({
        where: {
          organizationId,
          direction: "USER_INITIATED",
          eventKind: "connect",
          createdAt: { gte: since },
          contactId: { in: contactIds },
          ...(conversationId ? { conversationId } : {}),
          conversation: { is: { organizationId, status: { not: "RESOLVED" }, ...(channelId ? { channelId } : {}) } },
        },
        select: { id: true },
      });
      return call !== null;
    },
  
    async findOperationalLink({ organizationId, contactIds, channelId, optedOutAt, now, requestId }) {
      if (!contactIds.length) return null;
      // L2: pedido do próprio cliente em execução (agenda "scheduled" que o motor criou depois do bloqueio).
      if (requestId && optedOutAt) {
        const req = await db.aIV2ScheduledSend.findFirst({
          where: { id: requestId, organizationId, contactId: { in: contactIds }, kind: "scheduled", status: "SENDING", createdAt: { gt: optedOutAt } },
          select: { conversationId: true, createdAt: true },
        });
        if (req) {
          const from = new Date(req.createdAt.getTime() - OPERATIONAL_LINK_PARAMS.requestInboundWindowMs);
          const inbound = await db.message.findFirst({
            where: {
              organizationId,
              conversationId: req.conversationId,
              direction: "in",
              isPrivate: false,
              createdAt: { gte: from, lte: req.createdAt },
              conversation: { is: { organizationId, contactId: { in: contactIds }, status: { not: "RESOLVED" } } },
            },
            select: { id: true },
          });
          if (inbound) return "L2_pedido_do_cliente";
        }
      }
      // L3: atendimento aberto pelo cliente: vale a manifestação MAIS RECENTE. Entre as mensagens do cliente
      // ESTRITAMENTE posteriores ao bloqueio (a que pediu para parar, e as anteriores, não contam), na
      // conversa ativa do canal de saída, no prazo, a mais recente com texto legível não pode ser pedido de
      // parar (termos padrão OU termos próprios de qualquer agente da organização). O registro guarda a
      // hora do pedido (nunca alterada por um segundo pedido), não o id da mensagem: a exclusão é por
      // horário estritamente maior e o detector roda em memória sobre as poucas mensagens mais recentes.
      // Sem a hora do bloqueio, sem texto legível ou sem conseguir ler a configuração dos agentes: não vale.
      if (!optedOutAt) return null;
      const since = new Date(now.getTime() - OPERATIONAL_LINK_PARAMS.openServiceMaxAgeMs);
      const candidates = await db.message.findMany({
        where: {
          organizationId,
          direction: "in",
          isPrivate: false,
          createdAt: { gte: since, gt: optedOutAt },
          conversation: { is: { organizationId, contactId: { in: contactIds }, status: { not: "RESOLVED" }, ...(channelId ? { channelId } : {}) } },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: OPERATIONAL_LINK_PARAMS.openServiceMaxCandidates,
        select: { content: true },
      });
      const opens = await latestClientMessageOpensService(
        candidates.map((m) => m.content),
        async () => {
          const rows = await db.aIAgentConfig.findMany({ where: { organizationId }, select: { simpleConfig: true, draftConfig: true } });
          return stopTermsOfAgentConfigs(rows.flatMap((r) => [r.simpleConfig, r.draftConfig]));
        },
      );
      return opens ? "L3_atendimento_aberto" : null;
    },
  };
}

export const prismaFactsReader: OutboundFactsReader = createPrismaFactsReader(prismaBase);
