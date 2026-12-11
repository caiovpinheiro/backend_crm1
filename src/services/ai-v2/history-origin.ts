/**
 * Origem das mensagens do histórico que vai ao modelo.
 *
 * Quatro origens: cliente, agente de IA, equipe humana e sistema/automação.
 * Cliente e agente seguem como antes (papel "user" e "assistant", texto
 * intacto). Fala da equipe e de automação continua no papel "assistant" (o
 * provedor aceita) mas leva uma marca no começo do texto, para o modelo não
 * tomar como sua. Usa só campos que já existem na mensagem; sem coluna nova.
 */

export type HistoryOrigin = "team" | "system";

export const HISTORY_MARKS: Record<HistoryOrigin, string> = {
  team: "[equipe]",
  system: "[sistema]",
};

export interface HistoryOriginRow {
  direction: string;
  authorType: string;
  aiAgentUserId?: string | null;
  templateConfigId?: string | null;
}

/**
 * Origem de uma mensagem enviada (direction "out" ou bot). Devolve undefined
 * quando é do cliente ou do próprio agente: nada muda no histórico.
 * `dispatchAsAgent`: o disparo de campanha com texto hidratado segue contando
 * como fala do agente (comportamento anterior).
 */
export function historyOriginOf(row: HistoryOriginRow, dispatchAsAgent = false): HistoryOrigin | undefined {
  const sent = row.direction === "out" || row.authorType === "bot";
  if (!sent) return undefined;
  if (row.authorType === "system") return "system";
  if (row.authorType === "bot") {
    if (row.aiAgentUserId) return undefined;
    if (dispatchAsAgent && row.templateConfigId) return undefined;
    return "system";
  }
  if (row.authorType === "human") return "team";
  return undefined;
}

export function markHistoryContent(origin: HistoryOrigin, content: string): string {
  return `${HISTORY_MARKS[origin]} ${content}`;
}

/** Uma linha na instrução comum; só entra quando o histórico tem mensagem marcada. */
export const HISTORY_ORIGIN_NOTE =
  `# Origem das mensagens\nNo histórico, mensagem iniciada por "${HISTORY_MARKS.team}" foi escrita por uma pessoa da equipe, e por "${HISTORY_MARKS.system}" é aviso automático: nenhuma é sua. Não contradiga a equipe nem repita a marca na resposta.`;

export function applyHistoryOrigins<T extends { role: "user" | "assistant"; content: string; origin?: HistoryOrigin }>(
  messages: T[],
): { messages: Array<{ role: "user" | "assistant"; content: string }>; marked: boolean } {
  let marked = false;
  const out = messages.map((m) => {
    if (!m.origin) return m;
    marked = true;
    return { role: m.role, content: markHistoryContent(m.origin, m.content) };
  });
  return { messages: out, marked };
}
