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
  PROACTIVE_SENDS_STOPPED_KEY,
} from "@/lib/proactive-send-guard";

const log = getLogger("api/settings/proactive-sends");

const PERMISSION = "settings:proactive_sends";

const BodySchema = z.object({
  stopped: z.boolean(),
  reason: z.string().trim().max(500).optional(),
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
    await prisma.organizationSetting.upsert({
      where: { organizationId_key: { organizationId: orgId, key: PROACTIVE_SENDS_STOPPED_KEY } },
      update: { value },
      create: { organizationId: orgId, key: PROACTIVE_SENDS_STOPPED_KEY, value },
    });
    // A guarda não usa cache; isto só mantém leitores genéricos coerentes.
    await bumpCacheVersion(cacheVersionName("org_settings", orgId)).catch(() => undefined);

    await logAudit({
      entity: "settings",
      entityId: PROACTIVE_SENDS_STOPPED_KEY,
      action: parsed.stopped ? "proactive_sends_stop" : "proactive_sends_release",
      organizationId: orgId,
      actorId: r.session.user.id,
      actorEmail: r.session.user.email ?? null,
      before: { stopped: wasStopped },
      after: { stopped: parsed.stopped },
      metadata: parsed.reason ? { reason: parsed.reason } : undefined,
      ip: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
      userAgent: request.headers.get("user-agent"),
    });
    log.warn(
      { org: orgId, actor: r.session.user.id, stopped: parsed.stopped, wasStopped },
      "[proactive-sends] kill switch alterado",
    );
    return NextResponse.json({ stopped: parsed.stopped, previous: wasStopped });
  } catch (err) {
    log.error({ err, org: orgId }, "[proactive-sends] PUT falhou");
    return NextResponse.json({ message: "Erro ao alterar o kill switch." }, { status: 500 });
  }
}
