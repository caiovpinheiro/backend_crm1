/**
 * Processo-réplica do `queue-count.integration.test.ts` (não é teste nem roda
 * em produção). Recebe pelo IPC: `{ organizationId, userIds, reads }`; dispara
 * as leituras ao mesmo tempo e devolve quantos cálculos ESTE processo fez.
 */
import { waitUntilCacheReady } from "@/lib/cache";
import { metrics } from "@/lib/metrics";
import { prismaBase } from "@/lib/prisma-base";
import { runWithContext } from "@/lib/request-context";

import { readScreenQueueCounts } from "../queue-count-screen";

type Job = { organizationId: string; userIds: string[]; reads: number };

async function computes(): Promise<number> {
  const { values } = await metrics.distributionQueue.count.get();
  return values
    .filter((v) => v.metricName?.endsWith("_count"))
    .reduce((sum, v) => sum + v.value, 0);
}

async function main(): Promise<void> {
  await Promise.all([waitUntilCacheReady(5_000), prismaBase.$connect()]);
  process.on("message", (job: Job) => {
    void runWithContext(
      { organizationId: job.organizationId, userId: "system", isSuperAdmin: false },
      async () => {
        const before = await computes();
        const out = await Promise.allSettled(
          Array.from({ length: job.reads }, () =>
            readScreenQueueCounts(job.organizationId, job.userIds),
          ),
        );
        const ok = out.filter((o) => o.status === "fulfilled");
        process.send!({
          computes: (await computes()) - before,
          ok: ok.length,
          errors: out
            .filter((o) => o.status === "rejected")
            .map((o) => String((o as PromiseRejectedResult).reason)),
          totals: [
            ...new Set(
              ok.map((o) =>
                [...(o as PromiseFulfilledResult<{ counts: Map<string, number> }>).value.counts.values()]
                  .reduce((a, b) => a + b, 0),
              ),
            ),
          ],
        });
      },
    );
  });
  process.send!({ ready: true });
}

void main();
