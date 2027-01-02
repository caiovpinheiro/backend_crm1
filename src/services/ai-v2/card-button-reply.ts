/**
 * Resposta do agente depois do botão do cartão do produto
 * (`productPolicy.replyAfterCardButton`). Só leitura: nada aqui atribui nem altera a conversa.
 */
import { normalizeV2Config } from "@/lib/ai-v2/config";
import { prisma } from "@/lib/prisma";

/**
 * O agente que roda o turno liga a opção? Porta de tudo o que muda no turno por causa do
 * documento do botão: desligada, consultas, decisões e histórico são os de sempre.
 */
export function repliesAfterCardButton(config: { productPolicy?: { replyAfterCardButton?: boolean } | null }): boolean {
  return config.productPolicy?.replyAfterCardButton === true;
}

/** Remetente gravado no que o clique no botão envia sozinho (`product-button-click.ts`). */
export const CARD_BUTTON_SENDER = "Sistema";

/**
 * O agente fala depois que o botão do cartão já enviou o documento? Só quando a conversa
 * está aberta e JÁ está com um agente de IA ativo (motor simples) cuja configuração
 * publicada liga a opção. Não usa o resolver, que pode atribuir a conversa à IA. Erro = false.
 */
export async function agentRepliesAfterProductButton(conversationId: string): Promise<boolean> {
  try {
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        status: true,
        assignedTo: {
          select: { type: true, aiAgentConfig: { select: { active: true, engine: true, simpleConfig: true } } },
        },
      },
    });
    const agent = conv?.assignedTo?.type === "AI" ? conv.assignedTo.aiAgentConfig : null;
    if (!conv || conv.status === "RESOLVED" || !agent?.active || agent.engine !== "simple") return false;
    return repliesAfterCardButton(normalizeV2Config(agent.simpleConfig));
  } catch {
    return false;
  }
}

type MessageRow = {
  id?: string;
  direction?: string;
  messageType?: string | null;
  authorType?: string | null;
  senderName?: string | null;
  aiAgentUserId?: string | null;
  content?: string | null;
  createdAt?: Date;
};

/** Campos que `cardButtonDocuments` lê. */
export const CARD_BUTTON_ROW_SELECT = {
  id: true, direction: true, messageType: true, authorType: true, senderName: true, aiAgentUserId: true, content: true, createdAt: true,
} as const;

/** Documento que o próprio botão do cartão enviou (não é fala de agente, pessoa nem automação). */
export function isCardButtonDocument(m: MessageRow): boolean {
  return m.direction === "out" && m.messageType === "document" && m.authorType === "bot" && !m.aiAgentUserId && m.senderName === CARD_BUTTON_SENDER;
}

/**
 * Documentos que o botão enviou depois de um clique que faz parte deste turno. A mensagem
 * gravada não guarda o id do botão: qualquer clique do turno conta (por isso a porta é a opção do agente).
 */
export function cardButtonDocuments<T extends MessageRow>(rows: T[], messageIds: string[] | undefined): T[] {
  const at = (m: MessageRow) => new Date(m.createdAt ?? 0).getTime();
  const clicks = rows.filter((m) => m.direction === "in" && m.messageType === "interactive" && !!m.id && !!messageIds?.includes(m.id));
  if (clicks.length === 0) return [];
  const first = Math.min(...clicks.map(at));
  return rows.filter((m) => isCardButtonDocument(m) && at(m) >= first);
}

/** `cardButtonDocuments` lendo as mensagens recentes da conversa. Erro = nenhum. */
export async function loadCardButtonDocuments(conversationId: string, messageIds: string[] | undefined): Promise<MessageRow[]> {
  if (!messageIds?.length) return [];
  try {
    const rows = await prisma.message.findMany({
      where: { conversationId, isPrivate: false },
      orderBy: { createdAt: "desc" },
      take: 30,
      select: CARD_BUTTON_ROW_SELECT,
    });
    return cardButtonDocuments(rows, messageIds);
  } catch {
    return [];
  }
}

const CARD_BUTTON_FAILURE_PREFIX = "Botão do cartão sem resultado:";
const CARD_BUTTON_UNCONFIRMED = "o envio do documento não foi confirmado";

/** Texto da nota interna (equipe e agente; nunca vai à pessoa) quando o toque não gerou nada. */
export function cardButtonFailureText(f: { buttonLabel: string; productName: string; document: boolean; unconfirmed: boolean }): string {
  const what = f.document
    ? f.unconfirmed ? CARD_BUTTON_UNCONFIRMED : "o documento não pôde ser entregue"
    : "o que o botão faz não aconteceu";
  const product = f.productName ? ` de ${JSON.stringify(f.productName)}` : "";
  return `${CARD_BUTTON_FAILURE_PREFIX} a pessoa tocou no botão ${JSON.stringify(f.buttonLabel)} do cartão${product} e ${what}.`;
}

/** O fato da nota gravada depois de um clique deste turno, para o contexto do agente. Sem nota ou erro, "". */
export async function loadCardButtonFailureNote(conversationId: string, messageIds: string[] | undefined): Promise<string> {
  if (!messageIds?.length) return "";
  try {
    const clicks = await prisma.message.findMany({
      where: { conversationId, id: { in: messageIds }, direction: "in", messageType: "interactive" },
      select: { createdAt: true },
    });
    if (clicks.length === 0) return "";
    const since = new Date(Math.min(...clicks.map((c) => new Date(c.createdAt).getTime())));
    const notes = await prisma.message.findMany({
      where: {
        conversationId,
        isPrivate: true,
        messageType: "note",
        senderName: CARD_BUTTON_SENDER,
        content: { startsWith: CARD_BUTTON_FAILURE_PREFIX },
        createdAt: { gte: since },
      },
      orderBy: { createdAt: "asc" },
      take: 5,
      select: { content: true },
    });
    if (notes.length === 0) return "";
    const facts = [...new Set(notes.map((n) => n.content))].join(" ");
    // Sem confirmação, o documento pode ter chegado: o agente não afirma nem um lado nem o outro.
    const guidance = facts.includes(CARD_BUTTON_UNCONFIRMED)
      ? "Não se sabe se esse envio chegou: não afirme que enviou nem que não chegou, e não prometa reenvio."
      : "Nada foi enviado por esse toque até aqui: não diga que enviou nem prometa o envio.";
    return `${facts} ${guidance}`;
  } catch {
    return "";
  }
}

/** Fato neutro para o contexto do turno: o que o sistema já enviou pelo clique. Sem documento, "". */
export function cardButtonDocumentsNote(docs: MessageRow[]): string {
  if (docs.length === 0) return "";
  return `Pelo clique da pessoa no botão, o sistema já enviou a ela: ${JSON.stringify(docs.map((d) => d.content ?? ""))} (documento).`;
}
