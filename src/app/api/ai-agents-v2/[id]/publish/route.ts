import { NextResponse } from "next/server";

import { requireAuth, requirePermission, runInSessionContext } from "@/lib/auth-helpers";
import { checkPermission } from "@/lib/authz";
import { logAudit } from "@/lib/audit/log";
import { prisma } from "@/lib/prisma";
import {
  BreakGlassRequiredError,
  DraftChangedSinceValidationError,
  loadV2AgentPublishSnapshot,
  publishV2AgentVersion,
} from "@/services/ai-v2/agents";
import { validateV2AgentConfig, type ValidationFinding } from "@/services/ai-v2/config-validators";
import { ensureV2AgentSchema } from "@/services/ai-v2/ensure-schema";
import {
  AUDIT_EVENTS,
  BREAK_GLASS_PERMISSION,
  alertBreakGlass,
  classifyBlockingFindings,
  crossOrgReferenceFindings,
  findActiveBreakGlass,
  schemaFindings,
  writeConfigAuditSafe,
} from "@/services/ai-v2/publish-guard";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/ai-agents-v2/[id]/publish");

/**
 * Publica o rascunho como nova versão.
 *
 * - Validador indisponível → 503, não publica (falha fechada; nada contorna).
 * - Achado crítico (outra organização, formato inválido, código fora da
 *   lista de flexibilizáveis) → 409, nada contorna.
 * - Achado flexibilizável → 409; `?force=1` só publica com a permissão
 *   `ai_agent:publish_break_glass` e uma quebra de vidro vigente do próprio
 *   usuário para este agente (POST .../break-glass), consumida aqui.
 * - `?force=1` sem achado que bloqueia é ignorado: publica normal.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;

  return runInSessionContext(r.session, async () => {
    const orgId = r.session.user.organizationId!;
    const userId = r.session.user.id;
    const force = new URL(request.url).searchParams.get("force") === "1";

    const refuse = async (
      status: number,
      payload: Record<string, unknown> & { message: string; code: string },
      codes: string[] = [],
      headers?: Record<string, string>,
    ) => {
      await writeConfigAuditSafe(prisma, {
        organizationId: orgId,
        agentId: id,
        userId,
        event: AUDIT_EVENTS.publishRefused,
        diff: [
          { field: "reason", after: payload.code },
          { field: "force", after: force },
          ...(codes.length ? [{ field: "codes", after: codes }] : []),
        ],
      });
      return NextResponse.json(payload, { status, ...(headers ? { headers } : {}) });
    };

    try {
      await ensureV2AgentSchema();
      const body = (await request.json().catch(() => ({}))) as { comment?: unknown };
      const comment = typeof body?.comment === "string" ? body.comment : undefined;

      // 1) O que vai ser publicado, com o contador do rascunho fixado.
      // 2) Validadores. Qualquer exceção aqui barra a publicação.
      let draftVersion: number;
      let findings: ValidationFinding[];
      try {
        const snapshot = await loadV2AgentPublishSnapshot(id, orgId);
        if (!snapshot) return NextResponse.json({ message: "Agente não encontrado." }, { status: 404 });
        draftVersion = snapshot.draftVersion;
        const shape = schemaFindings(id, snapshot.raw);
        findings = shape.length > 0
          ? shape
          : [
              ...(await crossOrgReferenceFindings(orgId, id, snapshot.raw)),
              ...(await validateV2AgentConfig(orgId, id)),
            ];
      } catch (err) {
        log.error({ err, id }, "[POST /api/ai-agents-v2/[id]/publish] validação indisponível; publicação recusada");
        return await refuse(
          503,
          { message: "Não deu para conferir a configuração agora, então nada foi publicado. Tente de novo em instantes.", code: "VALIDATION_UNAVAILABLE" },
          [],
          { "Retry-After": "30" },
        );
      }

      const { critical, flexible } = classifyBlockingFindings(findings);
      const blocking = [...critical, ...flexible];
      const blockedMessage = `A configuração tem ${blocking.length} problema${blocking.length === 1 ? "" : "s"} que bloqueia${blocking.length === 1 ? "" : "m"} a publicação.`;

      if (critical.length > 0) {
        return await refuse(
          409,
          {
            message: `${blockedMessage} ${critical.length === 1 ? "Um deles não pode" : `${critical.length} deles não podem`} ser contornado${critical.length === 1 ? "" : "s"}, nem com quebra de vidro.`,
            code: "CONFIG_BLOCKED",
            findings: blocking,
            criticalFindings: critical,
            breakGlass: { allowed: false },
          },
          critical.map((f) => f.code),
        );
      }

      let breakGlass: { flexibleCodes: string[] } | undefined;
      if (flexible.length > 0) {
        const flexibleCodes = [...new Set(flexible.map((f) => f.code))];
        if (!force) {
          const grant = await findActiveBreakGlass(prisma, { organizationId: orgId, agentId: id, userId }).catch(() => null);
          return await refuse(
            409,
            {
              message: blockedMessage,
              code: "CONFIG_BLOCKED",
              findings: blocking,
              criticalFindings: [],
              breakGlass: { allowed: true, active: Boolean(grant), ...(grant ? { expiresAt: grant.expiresAt.toISOString() } : {}) },
            },
            flexibleCodes,
          );
        }
        const allowed = await checkPermission(
          { userId, organizationId: orgId, isSuperAdmin: Boolean(r.session.user.isSuperAdmin) },
          BREAK_GLASS_PERMISSION,
        );
        if (!allowed) {
          return await refuse(
            403,
            {
              message: "Publicar com problemas que bloqueiam exige a permissão de quebra de vidro, separada da de editar o agente.",
              code: "BREAK_GLASS_FORBIDDEN",
              required: BREAK_GLASS_PERMISSION,
            },
            flexibleCodes,
          );
        }
        breakGlass = { flexibleCodes };
      }

      let result: Awaited<ReturnType<typeof publishV2AgentVersion>>;
      try {
        result = await publishV2AgentVersion(id, orgId, userId, { comment, expectedDraftVersion: draftVersion, breakGlass });
      } catch (err) {
        if (err instanceof DraftChangedSinceValidationError) {
          return await refuse(409, { message: err.message, code: err.code, draftVersion: err.draftVersion });
        }
        if (err instanceof BreakGlassRequiredError) {
          return await refuse(403, { message: err.message, code: err.code }, breakGlass?.flexibleCodes ?? []);
        }
        throw err;
      }

      if (result.breakGlassGrantId) {
        const fields = { organizationId: orgId, agentId: id, userId, versionNumber: result.versionNumber, grantId: result.breakGlassGrantId, codes: breakGlass?.flexibleCodes ?? [] };
        alertBreakGlass("used", fields);
        await logAudit({
          entity: "ai_agent",
          entityId: id,
          action: "publish_break_glass_used",
          organizationId: orgId,
          actorId: userId,
          actorEmail: r.session.user.email ?? null,
          metadata: { versionNumber: result.versionNumber, grantId: result.breakGlassGrantId, codes: fields.codes },
        });
      }
      return NextResponse.json(result);
    } catch (err) {
      log.error({ err }, "[POST /api/ai-agents-v2/[id]/publish]");
      return NextResponse.json(
        { message: err instanceof Error ? err.message : "Erro ao publicar agente." },
        { status: 500 },
      );
    }
  });
}
