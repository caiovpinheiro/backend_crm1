/**
 * Contagem de fila por agregação SQL (só para a TELA da Distribuição).
 *
 * Mesma regra de `countQueueByLoadingConversations` (`queue.ts`), sem trazer
 * conversa nenhuma para o Node:
 *
 * - filas quentes: `activeInboxQueueGuardWhere` (OPEN, sem `closedAt`, sem
 *   `followUpAt`) — não depende de quem está olhando;
 * - `hasError = false`, departamento quando pedido;
 * - resposta contável: humana; + agente quando `countAgentReplyAsAnswered`;
 * - 1 card por contato+canal+conta (`inboxCardGroupKey`; `??""` = COALESCE),
 *   ou por conversa quando não há contato;
 * - Entrada (sem resposta contável) e Aguardando (respondida e o cliente
 *   falou por último) são deduplicadas em separado e somadas.
 *
 * Mudou a regra em `queue.ts`, mude aqui: o teste de igualdade
 * (`queue-count.integration.test.ts`) e a comparação no worker pegam a
 * diferença.
 */
import { Prisma } from "@prisma/client";

import { queryRawForOrg } from "@/lib/raw-sql/org-scoped";

export interface QueueCountParams {
  organizationId: string;
  userIds: string[];
  departmentIds?: string[] | null;
  countAgent: boolean;
}

/** SQL pronto (com parâmetros). Exportado para teste e diagnóstico. */
export function queueCountSql(p: QueueCountParams): Prisma.Sql {
  const departmentIds = (p.departmentIds ?? []).filter((id) => id.length > 0);
  const department =
    departmentIds.length > 0
      ? Prisma.sql`AND c."departmentId" = ANY(${departmentIds}::text[])`
      : Prisma.empty;
  return Prisma.sql`
    SELECT q."userId",
           (count(DISTINCT q.card) FILTER (WHERE NOT q.countable)
            + count(DISTINCT q.card) FILTER (WHERE q.countable AND q.direction = 'in'))::int
             AS "queueCount"
    FROM (
      SELECT c."assignedToId" AS "userId",
             (CASE WHEN COALESCE(c."contactId", '') <> ''
                   THEN 'c:' || c."contactId" || '::' || COALESCE(c."channel", '')
                        || '::' || COALESCE(c."channelId", '')
                   ELSE 'id:' || c."id"
              END) COLLATE "C" AS card,
             (c."hasHumanReply" OR (${p.countAgent}::boolean AND c."hasAgentReply")) AS countable,
             c."lastMessageDirection" AS direction
      FROM "conversations" c
      WHERE c."organizationId" = ${p.organizationId}
        AND c."assignedToId" = ANY(${p.userIds}::text[])
        AND c."status" = 'OPEN'
        AND c."closedAt" IS NULL
        AND c."followUpAt" IS NULL
        AND c."hasError" = false
        ${department}
    ) q
    WHERE NOT q.countable OR q.direction = 'in'
    GROUP BY q."userId"`;
}

/** Mapa userId → cards na fila. Quem não tem card não aparece (= 0). */
export async function countQueueBySql(
  client: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">,
  p: QueueCountParams,
): Promise<Map<string, number>> {
  if (p.userIds.length === 0) return new Map();
  // raw-sql-revisado: só contagem por atendente, com organizationId fixo no WHERE interno
  const rows = await queryRawForOrg<{ userId: string; queueCount: number }[]>(
    client,
    p.organizationId,
    queueCountSql(p),
  );
  return new Map(rows.map((r) => [r.userId, Number(r.queueCount)]));
}
