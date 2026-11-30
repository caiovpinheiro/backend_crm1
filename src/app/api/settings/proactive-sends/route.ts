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

import { logAudit } from "@/lib/audit/log";
import { requireAuth, requirePermission } from "@/lib/auth-helpers";
import { getLogger } from "@/lib/logger";
import { bumpCacheVersion, cacheVersionName } from "@/lib/cache/versions";
import { prisma } from "@/lib/prisma";
import {
  checkProactiveSend,
  parseProactiveSendsStopped,
  PROACTIVE_HOLD_MAX_HOURS_KEY,
  PROACTIVE_SENDS_STOPPED_KEY,
  readProactiveHoldMaxMs,
} from "@/lib/proactive-send-guard";

const log = getLogger("api/settings/proactive-sends");

const PERMISSION = "settings:proactive_sends";

const BodySchema = z.object({
  stopped: z.boolean(),
  reason: z.string().trim().max(500).optional(),
  /** Validade de um item retido, em horas inteiras dentro do teto (1–72). */
  holdMaxHours: z.number().int().min(1).max(72).optional(),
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
    const before = await prisma.organizationSetting.findFirst({
      where: { key: PROACTIVE_SENDS_STOPPED_KEY },
      select: { value: true },
    });
    const wasStopped = parseProactiveSendsStopped(before?.value ?? null);
    const value = parsed.stopped ? "true" : "false";
    // Só grava se o estado muda: `updatedAt` marca o acionamento e conta a
    // validade dos retidos; reenviar "true" não pode reiniciar esse relógio.
    if (wasStopped !== parsed.stopped || before?.value !== value) {
      await prisma.organizationSetting.upsert({
        where: { organizationId_key: { organizationId: orgId, key: PROACTIVE_SENDS_STOPPED_KEY } },
        update: { value },
        create: { organizationId: orgId, key: PROACTIVE_SENDS_STOPPED_KEY, value },
      });
    }
    const holdBefore = Math.round((await readProactiveHoldMaxMs(orgId)) / 3_600_000);
    if (parsed.holdMaxHours !== undefined && parsed.holdMaxHours !== holdBefore) {
      await prisma.organizationSetting.upsert({
        where: { organizationId_key: { organizationId: orgId, key: PROACTIVE_HOLD_MAX_HOURS_KEY } },
        update: { value: String(parsed.holdMaxHours) },
        create: { organizationId: orgId, key: PROACTIVE_HOLD_MAX_HOURS_KEY, value: String(parsed.holdMaxHours) },
      });
    }
    const holdAfter = parsed.holdMaxHours ?? holdBefore;
    // A guarda não usa cache; isto só mantém leitores genéricos coerentes.
    await bumpCacheVersion(cacheVersionName("org_settings", orgId)).catch(() => undefined);

    await logAudit({
      entity: "settings",
      entityId: PROACTIVE_SENDS_STOPPED_KEY,
      action: parsed.stopped ? "proactive_sends_stop" : "proactive_sends_release",
      organizationId: orgId,
      actorId: r.session.user.id,
      actorEmail: r.session.user.email ?? null,
      before: { stopped: wasStopped, holdMaxHours: holdBefore },
      after: { stopped: parsed.stopped, holdMaxHours: holdAfter },
      metadata: parsed.reason ? { reason: parsed.reason } : undefined,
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
