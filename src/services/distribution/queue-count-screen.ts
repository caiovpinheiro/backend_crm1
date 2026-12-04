/**
 * Contagem de fila da TELA da Distribuição: cache + escolha da contagem.
 *
 * Só `GET /api/distribution/responsibles` usa. O motor, o drain, a
 * redistribuição e `agent-capacity` seguem em `getQueueCounts`.
 *
 * Flag `distribution_queue_count_v2` (DISTRIBUTION_QUEUE_COUNT_V2): ligada =
 * agregação SQL; desligada = contagem antiga. Cache e trava valem nas duas.
 */
import { countAgentReplyAsAnswered } from "@/lib/conversation-reply-marking";
import { isFeatureEnabled } from "@/lib/feature-flags";
import { metrics } from "@/lib/metrics";
import { prisma } from "@/lib/prisma";

import { countQueueByLoadingConversations } from "./queue";
import {
  QueueCountPendingError,
  readQueueCounts,
  type QueueCountRead,
} from "./queue-count-cache";
import { countQueueBySql } from "./queue-count-sql";

export interface ScreenQueueRead extends QueueCountRead {
  /** Duração do cálculo feito por ESTA leitura (null = veio do cache). */
  computeMs: number | null;
}

export async function readScreenQueueCounts(
  organizationId: string,
  userIds: string[],
  departmentIds?: string[] | null,
): Promise<ScreenQueueRead> {
  const countAgent = await countAgentReplyAsAnswered(organizationId);
  const depts = (departmentIds ?? []).filter((id) => id.length > 0);
  let computeMs: number | null = null;
  try {
    const read = await readQueueCounts(
      { organizationId, departmentIds: depts, countAgent },
      async () => {
        const useSql = await isFeatureEnabled("distribution_queue_count_v2", organizationId);
        const params = { organizationId, userIds, departmentIds: depts, countAgent };
        const t0 = performance.now();
        let status = "error";
        try {
          const counts = useSql
            ? await countQueueBySql(prisma, params)
            : await countQueueByLoadingConversations(prisma, params);
          status = "ok";
          return counts;
        } finally {
          computeMs = performance.now() - t0;
          metrics.distributionQueue.count.observe(
            { source: useSql ? "v2" : "legacy", status },
            computeMs / 1000,
          );
        }
      },
    );
    metrics.distributionQueue.reads.inc({ result: read.result, store: read.store });
    return { ...read, computeMs: read.result === "miss" ? computeMs : null };
  } catch (err) {
    const result = err instanceof QueueCountPendingError ? "pending" : "error";
    metrics.distributionQueue.reads.inc({ result, store: "none" });
    throw err;
  }
}
