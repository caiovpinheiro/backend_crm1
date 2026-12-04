/**
 * GET /api/distribution/responsibles
 * Lista os responsáveis da Distribuição (usuários + config + presença +
 * expediente + fila atual + elegibilidade). Gateado pelo widget
 * `smart_distribution` e pela permissão `distribution:view` (os dois são
 * checados em TODA requisição, antes do cache).
 *
 * Query: `?type=<segmento>` (opcional) avalia `TYPE_INCOMPATIBLE`.
 *
 * Só a contagem de fila vem do cache (`queue-count-screen.ts`); status, pausa,
 * horário, presença e elegibilidade são lidos na hora.
 *
 * Resposta: `{ responsibles, updatedAt, version }` — `updatedAt` é o instante
 * da contagem. `ETag` fraco + `If-None-Match` → 304. `Server-Timing`: auth,
 * queue (hit|stale|miss, com o tempo de espera), count (só quando calculou),
 * list, serialize, total. Contagem que não fica pronta a tempo: 503 com
 * `Retry-After`.
 */

import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { can, loadAuthzContext } from "@/lib/authz";
import {
  RESPONSE_CACHE_CONTROL,
  RESPONSE_CACHE_VARY,
  computeResponseEtag,
  etagMatches,
} from "@/lib/cache/response-cache";
import { recordConditionalResponse } from "@/lib/metrics";
import { getOrgIdOrThrow } from "@/lib/request-context";
import { ServerTiming } from "@/lib/server-timing";
import { getDistributionResponsibles } from "@/services/distribution";
import { QueueCountPendingError } from "@/services/distribution/queue-count-cache";
import {
  readScreenQueueCounts,
  type ScreenQueueRead,
} from "@/services/distribution/queue-count-screen";
import {
  assertSmartDistributionEnabled,
  WidgetNotEnabledError,
} from "@/services/organization-widgets";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/distribution/responsibles");

const ROUTE = "/api/distribution/responsibles";

export async function GET(request: Request) {
  const timing = new ServerTiming();
  return withOrgContext(async (session) => {
    const ctx = await loadAuthzContext({
      userId: session.user.id,
      organizationId: session.user.organizationId,
      isSuperAdmin: session.user.isSuperAdmin,
    });
    if (!can(ctx, "distribution:view")) {
      return NextResponse.json(
        { message: "Acesso negado.", required: "distribution:view" },
        { status: 403 },
      );
    }

    try {
      await assertSmartDistributionEnabled();
    } catch (e) {
      if (e instanceof WidgetNotEnabledError) {
        return NextResponse.json(
          {
            message: "Módulo de Distribuição não habilitado para esta organização.",
            code: "SMART_DISTRIBUTION_NOT_ENABLED",
          },
          { status: 403 },
        );
      }
      throw e;
    }
    timing.add("auth", timing.totalMs());

    try {
      const orgId = getOrgIdOrThrow();
      const type = new URL(request.url).searchParams.get("type");
      let queue: ScreenQueueRead | null = null;
      const responsibles = await timing.time("list", () =>
        getDistributionResponsibles({
          distributionType: type,
          loadQueueCounts: async (userIds, departmentIds) => {
            const t0 = performance.now();
            const read = await readScreenQueueCounts(orgId, userIds, departmentIds);
            timing.add("queue", performance.now() - t0, read.result);
            if (read.computeMs !== null) timing.add("count", read.computeMs);
            queue = read;
            return read.counts;
          },
        }),
      );
      // Org sem usuário humano: não houve contagem.
      const read = queue as ScreenQueueRead | null;
      const body = timing.timeSync("serialize", () =>
        JSON.stringify({
          responsibles,
          updatedAt: read?.updatedAt.toISOString() ?? null,
          version: read?.version ?? null,
        }),
      );
      const etag = computeResponseEtag(orgId, body);
      const status = etagMatches(request.headers.get("if-none-match"), etag) ? 304 : 200;
      recordConditionalResponse(ROUTE, status);
      const headers: Record<string, string> = {
        ETag: etag,
        "Cache-Control": RESPONSE_CACHE_CONTROL,
        Vary: RESPONSE_CACHE_VARY,
        "Server-Timing": timing.header(),
      };
      if (status === 304) return new NextResponse(null, { status, headers });
      headers["Content-Type"] = "application/json";
      return new NextResponse(body, { status, headers });
    } catch (e) {
      if (e instanceof QueueCountPendingError) {
        return NextResponse.json(
          {
            message: "A contagem da fila está sendo calculada. Tente de novo em instantes.",
            code: "QUEUE_COUNT_PENDING",
            retryAfterMs: e.retryAfterMs,
          },
          { status: 503, headers: { "Retry-After": String(Math.ceil(e.retryAfterMs / 1000)) } },
        );
      }
      log.error({ err: e }, "[GET /api/distribution/responsibles] falhou");
      return NextResponse.json(
        { message: "Erro ao carregar responsáveis." },
        { status: 500 },
      );
    }
  });
}
