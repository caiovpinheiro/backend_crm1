import { NextResponse } from "next/server";

import { requireAuth, requirePermission, runInSessionContext } from "@/lib/auth-helpers";
import { logAudit } from "@/lib/audit/log";
import { ensureV2AgentSchema } from "@/services/ai-v2/ensure-schema";
import {
  BREAK_GLASS_PERMISSION,
  BreakGlassInputError,
  alertBreakGlass,
  openPublishBreakGlass,
  parseBreakGlassInput,
} from "@/services/ai-v2/publish-guard";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/ai-agents-v2/[id]/break-glass");

/**
 * Abre a quebra de vidro da publicação deste agente: autoriza UMA publicação
 * com achados flexibilizáveis, pelo próprio usuário, até vencer (padrão 30
 * min, teto 60). Exige `settings:ai` e `ai_agent:publish_break_glass`.
 * Motivo obrigatório (categoria + complemento curto, sem dado pessoal); grava
 * a trilha do agente, a auditoria central e o alerta.
 * Não contorna achado crítico nem validador indisponível.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;
  const deniedBreakGlass = await requirePermission(r.session.user, BREAK_GLASS_PERMISSION);
  if (deniedBreakGlass) return deniedBreakGlass;

  return runInSessionContext(r.session, async () => {
    const orgId = r.session.user.organizationId!;
    const userId = r.session.user.id;
    try {
      await ensureV2AgentSchema();
      const body = await request.json().catch(() => null);
      let input: ReturnType<typeof parseBreakGlassInput>;
      try {
        input = parseBreakGlassInput(body);
      } catch (err) {
        if (err instanceof BreakGlassInputError) return NextResponse.json({ message: err.message, code: err.code }, { status: 400 });
        throw err;
      }
      let opened: { grantId: string; expiresAt: Date };
      try {
        opened = await openPublishBreakGlass({ organizationId: orgId, agentId: id, userId, ...input });
      } catch (err) {
        if (err instanceof Error && err.message === "Agente não encontrado.") return NextResponse.json({ message: err.message }, { status: 404 });
        throw err;
      }
      const fields = { organizationId: orgId, agentId: id, userId, grantId: opened.grantId, category: input.category, minutes: input.minutes, expiresAt: opened.expiresAt.toISOString() };
      alertBreakGlass("open", fields);
      await logAudit({
        entity: "ai_agent",
        entityId: id,
        action: "publish_break_glass_open",
        organizationId: orgId,
        actorId: userId,
        actorEmail: r.session.user.email ?? null,
        metadata: { grantId: opened.grantId, minutes: input.minutes, expiresAt: fields.expiresAt, category: input.category, ...(input.note ? { note: input.note } : {}) },
      });
      return NextResponse.json({
        grantId: opened.grantId,
        expiresAt: fields.expiresAt,
        minutes: input.minutes,
        scope: "Uma publicação deste agente, por você, até vencer. Não contorna problema crítico.",
      });
    } catch (err) {
      log.error({ err }, "[POST /api/ai-agents-v2/[id]/break-glass]");
      return NextResponse.json({ message: "Erro ao abrir a quebra de vidro." }, { status: 500 });
    }
  });
}
