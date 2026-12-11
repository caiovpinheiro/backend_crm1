/**
 * GET  /api/cron/distribute-stuck-inbound          dry-run (só lista; inclui `silentAutomation`)
 * POST /api/cron/distribute-stuck-inbound?apply=1  enfileira no worker
 *
 * Destrava cliente preso na IA: conversa OPEN, responsável do tipo AI, sem
 * resposta humana e sem nenhuma outbound depois do último inbound. NÃO
 * envia mensagem ao cliente — só reatribui / enfileira na Distribuição.
 *
 * Autenticação: `Authorization: Bearer ${CRON_SECRET}` (`?secret=` ainda aceito, DEPRECADO — ver `requireCronSecret`).
 *
 * POST aplica via `distribution-execute` / `stuck-inbound` (mesmo jobId
 * do tick de inatividade — não roda o SQL duas vezes).
 */

import { NextResponse } from "next/server";

import { requireCronSecret } from "@/lib/auth/cron-secret";

import {
  allowInlineDistributionFallback,
} from "@/lib/distribution-drain-queue";
import {
  enqueueDistributionStuckInbound,
  stuckInboundEnqueueOpts,
} from "@/lib/distribution-execute-queue";
import { metrics } from "@/lib/metrics";
import {
  STUCK_INBOUND_MS,
  distributeStuckInbound,
  type StuckInboundOptions,
} from "@/services/ai/stuck-inbound-distribution";
import { releaseSilentAutomationConversations } from "@/services/automation-silent-release";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/cron/distribute-stuck-inbound");

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

function authorize(request: Request): NextResponse | null {
  return requireCronSecret(request);
}

function intParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseOpts(
  request: Request,
  applyDefault: boolean,
): StuckInboundOptions {
  const url = new URL(request.url);
  const stuckMs = intParam(
    url,
    "stuckMs",
    intParam(url, "minMinutes", STUCK_INBOUND_MS / 60_000) * 60_000,
  );
  const apply =
    applyDefault ||
    url.searchParams.get("apply") === "1" ||
    url.searchParams.get("apply") === "true";
  return {
    apply,
    stuckMs,
    sinceMs: intParam(url, "sinceMinutes", 0) * 60_000,
    limit: intParam(url, "limit", 50),
    organizationId: url.searchParams.get("org")?.trim() || null,
  };
}

async function enqueueApply(opts: StuckInboundOptions) {
  const queued = await enqueueDistributionStuckInbound(
    stuckInboundEnqueueOpts(opts),
  );
  if (queued) {
    return NextResponse.json(
      { ok: true, queued: true, jobId: "dsi-stuck-inbound" },
      { status: 202 },
    );
  }

  if (allowInlineDistributionFallback()) {
    const result = await distributeStuckInbound(opts);
    return NextResponse.json({ ok: true, ...result });
  }

  metrics.errors.inc({
    scope: "distribution.stuck-inbound",
    kind: "queue_unavailable",
  });
  log.warn("[cron/distribute-stuck-inbound] fila indisponível — skip sync fallback");
  return NextResponse.json(
    { ok: false, message: "Fila de distribuição indisponível." },
    { status: 503 },
  );
}

/** Dry-run: candidatos do stuck-inbound e da soltura de conversa órfã (só contagem). */
async function dryRun(opts: StuckInboundOptions) {
  const result = await distributeStuckInbound(opts);
  const silentAutomation = await releaseSilentAutomationConversations({
    apply: false,
    organizationId: opts.organizationId ?? null,
  });
  return { ok: true, ...result, silentAutomation };
}

export async function GET(request: Request) {
  const denied = authorize(request);
  if (denied) return denied;
  try {
    const opts = parseOpts(request, false);
    if (opts.apply) return enqueueApply(opts);
    return NextResponse.json(await dryRun(opts));
  } catch (e) {
    log.error({ err: e }, "[cron/distribute-stuck-inbound] falhou");
    return NextResponse.json(
      {
        ok: false,
        message: e instanceof Error ? e.message : "Erro na distribuicao.",
      },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  const denied = authorize(request);
  if (denied) return denied;
  try {
    const opts = parseOpts(request, true);
    if (!opts.apply) return NextResponse.json(await dryRun(opts));
    return enqueueApply(opts);
  } catch (e) {
    log.error({ err: e }, "[cron/distribute-stuck-inbound] falhou");
    return NextResponse.json(
      {
        ok: false,
        message: e instanceof Error ? e.message : "Erro na distribuicao.",
      },
      { status: 500 },
    );
  }
}
