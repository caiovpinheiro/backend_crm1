/**
 * CSAT: captura da resposta do cliente (sem abrir ticket, sem IA, sem fluxo).
 *
 * Chamado por `resolvePostCloseInbound` (que Meta e Baileys já usam antes de
 * abrir ticket novo), só com a pesquisa LIGADA na org e só quando a mensagem
 * pode ser nota ou opt-out. Procura um pedido `sent` do contato (e do canal)
 * dentro de `answerWindowHours`:
 * - só o número de 1 a 5: grava `score`, `answeredAt`, `status='answered'`;
 * - opt-out: `status='opted_out'` e a mensagem segue o caminho normal;
 * - qualquer outra coisa segue o caminho normal (o pedido vence como `expired`).
 *
 * Nenhum texto livre é gravado. Nunca lança: na dúvida, caminho normal.
 */

import { CSAT_CONFIG_KEY, parseCsatConfigOrDisabled } from "@/lib/csat/config";
import { getLogger } from "@/lib/logger";
import { getOrgSetting } from "@/lib/org-settings";
import { prismaBase } from "@/lib/prisma-base";
import { DEFAULT_OPT_OUT_TERMS, isOptOut } from "@/services/ai-v2/agenda";

import { CSAT_STATUS, parseCsatScore } from "./eligibility";

const log = getLogger("csat-answer");

export type CsatAnswerOutcome =
  | { kind: "answered"; conversationId: string; score: number }
  | { kind: "opted_out" };

/**
 * Pré-filtro PURO (sem consulta): só uma nota ou um opt-out padrão justifica ler
 * a configuração. Qualquer outro texto não toca o banco nem o cache. O opt-out
 * com termos próprios da org é pego na elegibilidade (última entrada da conversa).
 */
export function mayBeCsatReply(text: string | null | undefined): boolean {
  if (parseCsatScore(text) !== null) return true;
  return isOptOut(text, DEFAULT_OPT_OUT_TERMS);
}

export async function captureCsatReply(args: {
  organizationId: string | null;
  contactId: string;
  channelId: string | null;
  text: string | null | undefined;
  now?: Date;
  /** Leitura da chave (padrão: setting da org, em cache). */
  readConfig?: () => Promise<string | null>;
}): Promise<CsatAnswerOutcome | null> {
  try {
    if (!args.organizationId || !mayBeCsatReply(args.text)) return null;
    const raw = await (args.readConfig ?? (() => getOrgSetting(CSAT_CONFIG_KEY)))();
    const config = parseCsatConfigOrDisabled(raw);
    if (!config) return null; // desligado: nada mais é consultado.

    const now = args.now ?? new Date();
    const since = new Date(now.getTime() - config.answerWindowHours * 3_600_000);
    const pending = await prismaBase.conversationCsat.findFirst({
      where: {
        organizationId: args.organizationId,
        contactId: args.contactId,
        status: CSAT_STATUS.sent,
        sentAt: { gte: since, lte: now },
        ...(args.channelId ? { channelId: args.channelId } : {}),
      },
      orderBy: { sentAt: "desc" },
      select: { id: true, conversationId: true },
    });
    if (!pending) return null;

    const score = parseCsatScore(args.text);
    if (score !== null) {
      const r = await prismaBase.conversationCsat.updateMany({
        where: { id: pending.id, organizationId: args.organizationId, status: CSAT_STATUS.sent },
        data: { status: CSAT_STATUS.answered, score, answeredAt: now },
      });
      return r.count === 1 ? { kind: "answered", conversationId: pending.conversationId, score } : null;
    }

    if (isOptOut(args.text, config.optOutTerms)) {
      await prismaBase.conversationCsat.updateMany({
        where: { id: pending.id, organizationId: args.organizationId, status: CSAT_STATUS.sent },
        data: { status: CSAT_STATUS.optedOut },
      });
      return { kind: "opted_out" };
    }
    return null;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "[csat] captura da resposta falhou; caminho normal");
    return null;
  }
}
