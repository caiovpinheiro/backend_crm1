/**
 * Kill switch de envio proativo da organização (E0.1).
 *
 * Controle operacional (plano E0, seção 2.1): o estado seguro é o que para.
 * - GET: estado atual, lido direto no banco (o mesmo que os envios leem).
 * - PUT `{ stopped: boolean, reason?: string }`: aciona ou retira. Grava
 *   quem, quando, antes/depois e motivo em `audit_logs`.
 *
 * Permissão `settings:proactive_sends` (ADMIN tem por padrão). A chave não
 * pode ser escrita pela rota genérica `/api/settings/org`.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAuth, requirePermission } from "@/lib/auth-helpers";
import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import {
  checkProactiveSend,
  PROACTIVE_SENDS_STOPPED_KEY,
  readProactiveHoldMaxMs,
} from "@/lib/proactive-send-guard";
import { applyProactiveSendsStop, type ProactiveStopDb } from "@/lib/proactive-send-stop";

const log = getLogger("api/settings/proactive-sends");

const PERMISSION = "settings:proactive_sends";

const BodySchema = z.object({
  stopped: z.boolean(),
  reason: z.string().trim().max(500).optional(),
  /** Validade de um item retido, em horas inteiras dentro do teto (1–72). */
  holdMaxHours: z.number().int().min(1).max(72).optional(),
  /** Soltura em ritmo: itens por minuto (1–600); null volta ao padrão (sem limite). */
  releaseRatePerMinute: z.number().int().min(1).max(600).nullable().optional(),
  /** Teto de atraso do retido, em minutos (1–4320); null volta ao padrão (só a validade em horas). */
  maxDelayMinutes: z.number().int().min(1).max(4320).nullable().optional(),
  /** Teto do backoff da nova leitura do retido, em minutos (5–240); null volta a 5 min fixos. */
  backoffMaxMinutes: z.number().int().min(5).max(240).nullable().optional(),
});

export async function GET() {
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, PERMISSION);
  if (denied) return denied;

  const decision = await checkProactiveSend({
    organizationId: r.session.user.organizationId,
    origin: "api_external",
  });
  const row = await prisma.organizationSetting
    .findFirst({
      where: { key: PROACTIVE_SENDS_STOPPED_KEY },
      select: { updatedAt: true },
    })
    .catch(() => null);
  return NextResponse.json({
    stopped: !decision.allowed,
    // false = leitura falhou: os envios proativos estão retidos (falha fechada).
    readable: decision.allowed || decision.reason === "stopped",
    updatedAt: row?.updatedAt ?? null,
    holdMaxHours: Math.round((await readProactiveHoldMaxMs(r.session.user.organizationId)) / 3_600_000),
  });
}

export async function PUT(request: Request) {
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, PERMISSION);
  if (denied) return denied;

  const orgId = r.session.user.organizationId;
  if (!orgId) {
    return NextResponse.json({ message: "Organização não identificada." }, { status: 400 });
  }

  let parsed: z.infer<typeof BodySchema>;
  try {
    parsed = BodySchema.parse(await request.json());
  } catch {
    return NextResponse.json(
      { message: "Corpo inválido. Envie { stopped: boolean, reason?: string }." },
      { status: 400 },
    );
  }

  try {
    const { wasStopped, holdAfter } = await applyProactiveSendsStop({
      db: prisma as unknown as ProactiveStopDb,
      organizationId: orgId,
      stopped: parsed.stopped,
      holdMaxHours: parsed.holdMaxHours,
      releaseRatePerMinute: parsed.releaseRatePerMinute,
      maxDelayMinutes: parsed.maxDelayMinutes,
      backoffMaxMinutes: parsed.backoffMaxMinutes,
      reason: parsed.reason,
      actorId: r.session.user.id,
      actorEmail: r.session.user.email ?? null,
      ip: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
      userAgent: request.headers.get("user-agent"),
    });
    log.warn(
      { org: orgId, actor: r.session.user.id, stopped: parsed.stopped, wasStopped },
      "[proactive-sends] kill switch alterado",
    );
    return NextResponse.json({ stopped: parsed.stopped, previous: wasStopped, holdMaxHours: holdAfter });
  } catch (err) {
    log.error({ err, org: orgId }, "[proactive-sends] PUT falhou");
    return NextResponse.json({ message: "Erro ao alterar o kill switch." }, { status: 500 });
  }
}
