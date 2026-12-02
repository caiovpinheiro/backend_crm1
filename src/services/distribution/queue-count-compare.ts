/**
 * Comparação contagem antiga × SQL, no WORKERS (nunca na API).
 *
 * Só para as variantes que a tela leu nos últimos 2 min. As duas contagens
 * rodam na mesma transação REPEATABLE READ, somente leitura: enxergam o mesmo
 * snapshot, então qualquer diferença é de regra, não de tempo.
 */
import { Prisma } from "@prisma/client";

import { tryClaim } from "@/lib/cache";
import { getLogger } from "@/lib/logger";
import { metrics } from "@/lib/metrics";
import { prisma } from "@/lib/prisma";
import { withSystemContext } from "@/lib/webhook-context";

import { countQueueByLoadingConversations } from "./queue";
import { recentQueueReaders, type QueueCountVariant } from "./queue-count-cache";
import { countQueueBySql } from "./queue-count-sql";

const log = getLogger("distribution.queue-compare");

export const QUEUE_COMPARE_EVERY_MS = 10 * 60_000;
export const QUEUE_COMPARE_READ_WINDOW_MS = 2 * 60_000;

export interface QueueCountDiff {
  userId: string;
  legacy: number;
  v2: number;
}

export function diffQueueCounts(
  legacy: Map<string, number>,
  v2: Map<string, number>,
): QueueCountDiff[] {
  const out: QueueCountDiff[] = [];
  for (const userId of new Set([...legacy.keys(), ...v2.keys()])) {
    const a = legacy.get(userId) ?? 0;
    const b = v2.get(userId) ?? 0;
    if (a !== b) out.push({ userId, legacy: a, v2: b });
  }
  return out;
}

/** Roda as duas contagens no mesmo snapshot e devolve as diferenças. */
export function compareQueueCounts(variant: QueueCountVariant): Promise<{
  users: number;
  diffs: QueueCountDiff[];
}> {
  const { organizationId, departmentIds, countAgent } = variant;
  return withSystemContext(organizationId, () =>
    prisma.$transaction(
      async (tx) => {
        // raw-sql-revisado: só marca a transação como somente leitura, não toca em tabela
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const users = await tx.user.findMany({
          where: { type: "HUMAN", organizationId },
          select: { id: true },
        });
        const params = {
          organizationId,
          userIds: users.map((u) => u.id),
          departmentIds,
          countAgent,
        };
        const legacy = await countQueueByLoadingConversations(tx, params);
        const v2 = await countQueueBySql(tx, params);
        return { users: users.length, diffs: diffQueueCounts(legacy, v2) };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: 10_000,
        timeout: 90_000,
      },
    ),
  );
}

/** Uma rodada: um processo por janela de 10 min, uma variante por vez. */
export async function runQueueCountComparison(): Promise<void> {
  const slot = Math.floor(Date.now() / QUEUE_COMPARE_EVERY_MS);
  if (!(await tryClaim(`distq:compare:${slot}`, QUEUE_COMPARE_EVERY_MS / 1000))) return;
  for (const variant of await recentQueueReaders(QUEUE_COMPARE_READ_WINDOW_MS)) {
    const ctx = {
      organizationId: variant.organizationId,
      departmentIds: variant.departmentIds,
      countAgent: variant.countAgent,
    };
    try {
      const { users, diffs } = await compareQueueCounts(variant);
      metrics.distributionQueue.compare.inc({ result: diffs.length > 0 ? "diff" : "equal" });
      for (const d of diffs) log.warn({ ...ctx, ...d }, "contagem de fila divergente");
      log.info({ ...ctx, users, diffs: diffs.length }, "contagem de fila comparada");
    } catch (err) {
      metrics.distributionQueue.compare.inc({ result: "error" });
      log.error({ ...ctx, err }, "comparação da contagem de fila falhou");
    }
  }
}
