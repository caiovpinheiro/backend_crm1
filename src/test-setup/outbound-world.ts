/**
 * Banco em memória para os testes da decisão central de envio
 * (`outbound-decision`): implementa `OutboundFactsReader` com a MESMA semântica
 * da leitura real (`prismaFactsReader`), que os testes de integração conferem
 * contra Postgres. Permite injetar falha de leitura por tipo de consulta.
 */
import { phoneMatchVariants } from "@/lib/phone";
import { SESSION_WINDOW_MS } from "@/lib/channel-session-window";
import {
  classifyJid,
  latestClientMessageOpensService,
  OPERATIONAL_LINK_PARAMS,
  phonesConfirm,
  stopTermsOfAgentConfigs,
  type OptOutLookup,
  type OutboundDestination,
  type OutboundFactsReader,
} from "@/lib/outbound-facts";

export type WContact = {
  id: string;
  organizationId: string;
  phone?: string | null;
  email?: string | null;
  bsuid?: string | null;
  psid?: string | null;
  jid?: string | null;
  visitorId?: string | null;
};
export type WOptOut = { organizationId: string; contactId: string; active: boolean; optedOutAt: Date; source: string };
export type WConversation = { id: string; organizationId: string; contactId: string; channelId: string | null; status: "OPEN" | "RESOLVED" | "PENDING" | "SNOOZED"; waJid?: string | null };
export type WMessage = { id: string; organizationId: string; conversationId: string; direction: "in" | "out"; createdAt: Date; channelId?: string | null; isPrivate?: boolean; content?: string | null };
export type WDeal = { id: string; organizationId: string; contactId: string; status: "OPEN" | "WON" | "LOST"; closedAt: Date | null };
export type WAgenda = {
  id: string; organizationId: string; contactId: string; conversationId: string;
  kind: "scheduled" | "followup"; status: "PENDING" | "SENDING" | "SENT" | "CANCELLED" | "FAILED"; createdAt: Date;
};
export type WChannel = { id: string; organizationId: string; sessionResetAt?: Date | null };
export type WCall = { id: string; organizationId: string; contactId: string; conversationId: string; direction: string; eventKind: string; createdAt: Date };
export type WEmail = { id: string; organizationId: string; accountEmail: string; contactId: string; folder: "INBOX" | "SENT"; receivedAt: Date };

/** Agente de IA: só o que o L3 lê (configurações publicada e rascunho, onde mora `autoSend.optOutTerms`). */
export type WAgent = { id: string; organizationId: string; simpleConfig: unknown; draftConfig: unknown };

export type FailKind = "lookup" | "resolve" | "context" | "link" | "agents";

export function createOutboundWorld(now: Date = new Date("2026-12-11T12:00:00Z")) {
  const w = {
    now,
    contacts: [] as WContact[],
    optouts: [] as WOptOut[],
    conversations: [] as WConversation[],
    messages: [] as WMessage[],
    deals: [] as WDeal[],
    agenda: [] as WAgenda[],
    channels: [] as WChannel[],
    calls: [] as WCall[],
    emails: [] as WEmail[],
    agents: [] as WAgent[],
    fail: new Set<FailKind>(),
    reads: { lookup: 0, resolve: 0, context: 0, link: 0, agents: 0 },
  };
  let seq = 0;
  const id = (p: string) => `${p}-${++seq}`;
  const boom = (k: FailKind) => {
    if (w.fail.has(k)) throw Object.assign(new Error(`falha injetada: ${k}`), { code: "P2021" });
  };
  const hoursAgo = (h: number) => new Date(w.now.getTime() - h * 3_600_000);
  /**
   * Espelha o leitor real: LID/JID desconhecido resolve pela conversa do envio (mesma organização), por
   * qualquer conversa da MESMA organização com aquele waJid (qualquer canal) ou por contacts.whatsappJid.
   */
  const jidContacts = (organizationId: string, jid: string, conversationId: string | null | undefined): string[] => {
    const ids = new Set<string>();
    if (conversationId) {
      const own = w.conversations.find((c) => c.id === conversationId && c.organizationId === organizationId);
      if (own) ids.add(own.contactId);
    }
    for (const c of w.conversations) if (c.organizationId === organizationId && c.waJid === jid) ids.add(c.contactId);
    for (const c of w.contacts) if (c.organizationId === organizationId && c.jid === jid) ids.add(c.id);
    return [...ids];
  };
  const needsMapping = (jid: string | null | undefined) => {
    const k = classifyJid(jid);
    return k === "lid" || k === "other";
  };

  const reader: OutboundFactsReader = {
    async lookupOptOuts({ organizationId, destination }): Promise<OptOutLookup> {
      w.reads.lookup++;
      if (w.fail.has("lookup")) return { state: "INDISPONIVEL", cause: "P2021" };
      const d = destination;
      const phones = (d.phones ?? []).filter(Boolean) as string[];
      const emails = (d.emails ?? []).filter(Boolean).map((e) => String(e).toLowerCase());
      const noId = !d.contactId && !phones.some((p) => p.replace(/\D/g, "").length >= 8) && !emails.length && !d.bsuid && !d.psid && !d.jid && !d.visitorId;
      if (noId) return { state: "INDISPONIVEL", cause: "sem_identificador" };
      const mapped = needsMapping(d.jid) ? jidContacts(organizationId, d.jid!, d.conversationId) : [];
      const hits = w.optouts
        .filter((o) => o.organizationId === organizationId && o.active)
        .filter((o) => {
          const c = w.contacts.find((x) => x.id === o.contactId && x.organizationId === organizationId);
          if (!c) return o.contactId === d.contactId;
          if (d.contactId && c.id === d.contactId) return true;
          if (mapped.includes(c.id)) return true;
          if (emails.length && c.email && emails.includes(c.email.toLowerCase())) return true;
          if (d.bsuid && c.bsuid === d.bsuid) return true;
          if (d.psid && c.psid === d.psid) return true;
          if (d.jid && c.jid === d.jid) return true;
          if (d.visitorId && c.visitorId === d.visitorId) return true;
          return phonesConfirm(c.phone, phones);
        })
        .map((o) => ({ contactId: o.contactId, optedOutAt: o.optedOutAt, source: o.source }));
      if (hits.length) return { state: "ATIVO", hits };
      if (needsMapping(d.jid) && mapped.length === 0) return { state: "INDISPONIVEL", cause: "jid_nao_resolvido" };
      return { state: "NENHUM" };
    },

    async resolveContactIds({ organizationId, destination, seed }) {
      w.reads.resolve++;
      boom("resolve");
      const d: OutboundDestination = destination;
      const variants = new Set((d.phones ?? []).flatMap((p) => phoneMatchVariants(p)));
      const emails = (d.emails ?? []).filter(Boolean).map((e) => String(e).toLowerCase());
      const ids = new Set(seed);
      if (d.contactId) ids.add(d.contactId);
      if (needsMapping(d.jid)) for (const id of jidContacts(organizationId, d.jid!, d.conversationId)) ids.add(id);
      for (const c of w.contacts.filter((x) => x.organizationId === organizationId)) {
        if (c.phone && variants.has(c.phone)) ids.add(c.id);
        if (c.email && emails.includes(c.email.toLowerCase())) ids.add(c.id);
        if (d.bsuid && c.bsuid === d.bsuid) ids.add(c.id);
        if (d.psid && c.psid === d.psid) ids.add(c.id);
        if (d.jid && c.jid === d.jid) ids.add(c.id);
        if (d.visitorId && c.visitorId === d.visitorId) ids.add(c.id);
      }
      return [...ids];
    },

    async hasReplyContext({ organizationId, contactIds, channelId, mailbox, now: at, conversationId }) {
      w.reads.context++;
      boom("context");
      if (conversationId && !channelId) return false;
      let since = new Date(at.getTime() - SESSION_WINDOW_MS);
      const ch = channelId ? w.channels.find((c) => c.id === channelId && c.organizationId === organizationId) : null;
      if (ch?.sessionResetAt && ch.sessionResetAt.getTime() > since.getTime()) since = ch.sessionResetAt;
      if (mailbox) {
        return w.emails.some(
          (e) => e.organizationId === organizationId && e.folder === "INBOX" && contactIds.includes(e.contactId) && e.accountEmail.toLowerCase() === mailbox.toLowerCase() && e.receivedAt >= since,
        );
      }
      const activeConvs = w.conversations.filter(
        (c) => c.organizationId === organizationId && contactIds.includes(c.contactId) && c.status !== "RESOLVED" && (!channelId || c.channelId === channelId) && (!conversationId || c.id === conversationId),
      );
      const inbound = w.messages.some(
        (m) =>
          m.organizationId === organizationId && m.direction === "in" && !m.isPrivate && m.createdAt >= since &&
          activeConvs.some((c) => c.id === m.conversationId) && (!channelId || m.channelId === channelId || m.channelId == null),
      );
      if (inbound) return true;
      return w.calls.some(
        (c) =>
          c.organizationId === organizationId && c.direction === "USER_INITIATED" && c.eventKind === "connect" && c.createdAt >= since &&
          contactIds.includes(c.contactId) && activeConvs.some((v) => v.id === c.conversationId),
      );
    },

    async findOperationalLink({ organizationId, contactIds, channelId, optedOutAt, now: at, requestId }) {
      w.reads.link++;
      boom("link");
      if (requestId && optedOutAt) {
        const req = w.agenda.find(
          (a) => a.id === requestId && a.organizationId === organizationId && contactIds.includes(a.contactId) && a.kind === "scheduled" && a.status === "SENDING" && a.createdAt > optedOutAt,
        );
        if (req) {
          const from = new Date(req.createdAt.getTime() - OPERATIONAL_LINK_PARAMS.requestInboundWindowMs);
          const conv = w.conversations.find((c) => c.id === req.conversationId && c.organizationId === organizationId && contactIds.includes(c.contactId) && c.status !== "RESOLVED");
          if (conv && w.messages.some((m) => m.conversationId === conv.id && m.organizationId === organizationId && m.direction === "in" && !m.isPrivate && m.createdAt >= from && m.createdAt <= req.createdAt)) {
            return "L2_pedido_do_cliente";
          }
        }
      }
      if (!optedOutAt) return null;
      const since = new Date(at.getTime() - OPERATIONAL_LINK_PARAMS.openServiceMaxAgeMs);
      const convs = w.conversations.filter(
        (c) => c.organizationId === organizationId && contactIds.includes(c.contactId) && c.status !== "RESOLVED" && (!channelId || c.channelId === channelId),
      );
      // Espelha o leitor real: as mais recentes do prazo, posteriores ao bloqueio; vale a mais recente com
      // texto legível; o detector e a leitura da configuração dos agentes (só depois de achar uma legível) rodam em memória.
      const candidates = w.messages
        .filter((m) => m.organizationId === organizationId && m.direction === "in" && !m.isPrivate && m.createdAt >= since && m.createdAt > optedOutAt && convs.some((c) => c.id === m.conversationId))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, OPERATIONAL_LINK_PARAMS.openServiceMaxCandidates);
      const opens = await latestClientMessageOpensService(
        candidates.map((m) => m.content),
        async () => {
          w.reads.agents++;
          boom("agents");
          return stopTermsOfAgentConfigs(w.agents.filter((a) => a.organizationId === organizationId).flatMap((a) => [a.simpleConfig, a.draftConfig]));
        },
      );
      return opens ? "L3_atendimento_aberto" : null;
    },
  };

  const api = {
    w,
    reader,
    hoursAgo,
    contact(c: Partial<WContact> & { organizationId?: string } = {}): WContact {
      const row: WContact = { id: c.id ?? id("ct"), organizationId: c.organizationId ?? "org-1", phone: c.phone ?? null, email: c.email ?? null, bsuid: c.bsuid ?? null, psid: c.psid ?? null, jid: c.jid ?? null, visitorId: c.visitorId ?? null };
      w.contacts.push(row);
      return row;
    },
    block(contactId: string, o: { organizationId?: string; at?: Date; source?: string } = {}): WOptOut {
      const row = { organizationId: o.organizationId ?? "org-1", contactId, active: true, optedOutAt: o.at ?? hoursAgo(48), source: o.source ?? "human" };
      w.optouts.push(row);
      return row;
    },
    conversation(c: Partial<WConversation> & { contactId: string }): WConversation {
      const row: WConversation = { id: c.id ?? id("cv"), organizationId: c.organizationId ?? "org-1", contactId: c.contactId, channelId: c.channelId === undefined ? "ch-1" : c.channelId, status: c.status ?? "OPEN", waJid: c.waJid ?? null };
      w.conversations.push(row);
      return row;
    },
    /** Mensagem do cliente. Sem `content`, é uma mensagem comum (nunca pedido de parar). */
    inbound(conversationId: string, o: { hoursAgo?: number; channelId?: string | null; organizationId?: string; at?: Date; content?: string | null } = {}): WMessage {
      const row: WMessage = { id: id("m"), organizationId: o.organizationId ?? "org-1", conversationId, direction: "in", createdAt: o.at ?? hoursAgo(o.hoursAgo ?? 1), channelId: o.channelId === undefined ? "ch-1" : o.channelId, content: o.content === undefined ? "Qual é o prazo de entrega?" : o.content };
      w.messages.push(row);
      return row;
    },
    deal(d: Partial<WDeal> & { contactId: string }): WDeal {
      const row: WDeal = { id: d.id ?? id("dl"), organizationId: d.organizationId ?? "org-1", contactId: d.contactId, status: d.status ?? "WON", closedAt: d.closedAt === undefined ? hoursAgo(24 * 30) : d.closedAt };
      w.deals.push(row);
      return row;
    },
    agenda(a: Partial<WAgenda> & { contactId: string; conversationId: string }): WAgenda {
      const row: WAgenda = { id: a.id ?? id("ag"), organizationId: a.organizationId ?? "org-1", contactId: a.contactId, conversationId: a.conversationId, kind: a.kind ?? "scheduled", status: a.status ?? "SENDING", createdAt: a.createdAt ?? hoursAgo(10) };
      w.agenda.push(row);
      return row;
    },
    /** Agente de IA da organização com termos de parar próprios (`autoSend.optOutTerms`) na configuração publicada. */
    agent(a: { organizationId?: string; optOutTerms?: string[]; simpleConfig?: unknown; draftConfig?: unknown } = {}): WAgent {
      const row: WAgent = {
        id: id("agt"),
        organizationId: a.organizationId ?? "org-1",
        simpleConfig: a.simpleConfig !== undefined ? a.simpleConfig : a.optOutTerms ? { autoSend: { optOutTerms: a.optOutTerms } } : {},
        draftConfig: a.draftConfig ?? null,
      };
      w.agents.push(row);
      return row;
    },
    channel(c: Partial<WChannel> = {}): WChannel {
      const row: WChannel = { id: c.id ?? "ch-1", organizationId: c.organizationId ?? "org-1", sessionResetAt: c.sessionResetAt ?? null };
      w.channels.push(row);
      return row;
    },
  };
  return api;
}

export type OutboundWorld = ReturnType<typeof createOutboundWorld>;
