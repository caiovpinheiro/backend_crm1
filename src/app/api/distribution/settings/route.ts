/**
 * GET/PUT /api/distribution/settings
 * Configurações org-scoped da Distribuição Inteligente.
 *
 * Expõe:
 *   - `respectDepartment`:
 *       - false (default): distribuição CLÁSSICA org-wide (todos os elegíveis),
 *         ignorando departamento — nada fica preso na fila por falta de roteamento.
 *       - true: quando a conversa tem um departamento com distribuição automática
 *         ligada, restringe aos membros desse departamento; sem departamento cai
 *         no org-wide (ou em `fallbackDepartmentId`, se definido).
 *   - `fallbackDepartmentId` (só vale com `respectDepartment` ligado):
 *       - null (default): lead sem departamento vai para todos os elegíveis.
 *       - id: lead sem departamento vai SÓ para os membros desse departamento;
 *         se nenhum estiver elegível, espera na fila (fronteira estrita).
 *   - `enabled`:
 *       - true: atribui só no bloco `execute_distribution` da automação,
 *         na ferramenta `execute_distribution` do agente de IA (se estiver
 *         em `enabledTools`) e na redistribuição manual. Não sorteia
 *         conversa nova sozinho.
 *       - false: ninguém é atribuído.
 *   - `autoOnInbound`:
 *       - true: o inbound sem responsável entra na fila sozinho.
 *       - false: só distribui quando automação / IA / operador pedir.
 *       - Sem valor salvo vale true (orgs antigas). Org nova nasce com
 *         false gravado no signup (`services/distribution/auto-on-inbound.ts`).
 *
 * PUT aceita atualização PARCIAL (só grava as chaves presentes no corpo).
 * Gateado por `smart_distribution` + `distribution:execute`.
 */

import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { can, loadAuthzContext } from "@/lib/authz";
import {
  deleteOrgSetting,
  getOrgSetting,
  getOrgSettingBool,
  setOrgSetting,
  setOrgSettingBool,
} from "@/lib/org-settings";
import { prisma } from "@/lib/prisma";
import {
  AUTO_ON_INBOUND_KEY,
  LEGACY_AUTO_ON_INBOUND_DEFAULT,
} from "@/services/distribution/auto-on-inbound";
import { DISTRIBUTION_ENABLED_KEY } from "@/services/distribution/enabled";
import { LEADS_DISTRIBUTION_ENABLED_KEY } from "@/services/distribution/leads/enabled";
import {
  DISTRIBUTION_MODE_KEY,
  parseDistributionMode,
  type OrgDistributionMode,
} from "@/services/distribution/mode";
import {
  assertSmartDistributionEnabled,
  WidgetNotEnabledError,
} from "@/services/organization-widgets";

const RESPECT_DEPT_KEY = "distribution.respectDepartment";
const FALLBACK_DEPT_KEY = "distribution.fallbackDepartmentId";
const ENABLED_KEY = DISTRIBUTION_ENABLED_KEY;

async function guard(session: {
  user: { id: string; organizationId: string | null; isSuperAdmin: boolean };
}): Promise<NextResponse | null> {
  const ctx = await loadAuthzContext({
    userId: session.user.id,
    organizationId: session.user.organizationId,
    isSuperAdmin: session.user.isSuperAdmin,
  });
  if (!can(ctx, "distribution:execute")) {
    return NextResponse.json(
      { message: "Acesso negado.", required: "distribution:execute" },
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
  return null;
}

async function readSettings() {
  const [respectDepartment, autoOnInbound, enabled, fallbackDepartmentId, modeRaw] =
    await Promise.all([
      getOrgSettingBool(RESPECT_DEPT_KEY, false),
      getOrgSettingBool(AUTO_ON_INBOUND_KEY, LEGACY_AUTO_ON_INBOUND_DEFAULT),
      getOrgSettingBool(ENABLED_KEY, true),
      getOrgSetting(FALLBACK_DEPT_KEY),
      getOrgSetting(DISTRIBUTION_MODE_KEY),
    ]);
  const mode: OrgDistributionMode = parseDistributionMode(modeRaw);
  return {
    respectDepartment,
    autoOnInbound,
    enabled,
    fallbackDepartmentId: fallbackDepartmentId || null,
    mode,
  };
}

export async function GET() {
  return withOrgContext(async (session) => {
    const denied = await guard(session);
    if (denied) return denied;
    return NextResponse.json(await readSettings());
  });
}

export async function PUT(req: Request) {
  return withOrgContext(async (session) => {
    const denied = await guard(session);
    if (denied) return denied;
    const body = (await req.json().catch(() => ({}))) as {
      respectDepartment?: unknown;
      autoOnInbound?: unknown;
      enabled?: unknown;
      fallbackDepartmentId?: unknown;
      mode?: unknown;
    };

    // Atualização PARCIAL: só toca as chaves presentes no corpo.
    if ("respectDepartment" in body) {
      await setOrgSettingBool(RESPECT_DEPT_KEY, Boolean(body.respectDepartment));
    }
    if ("autoOnInbound" in body) {
      await setOrgSettingBool(AUTO_ON_INBOUND_KEY, Boolean(body.autoOnInbound));
    }
    if ("enabled" in body) {
      await setOrgSettingBool(ENABLED_KEY, Boolean(body.enabled));
    }
    if ("mode" in body) {
      if (body.mode !== "smart" && body.mode !== "leads") {
        return NextResponse.json(
          { message: "mode deve ser smart ou leads." },
          { status: 400 },
        );
      }
      await setOrgSetting(DISTRIBUTION_MODE_KEY, body.mode);
      // Motor Por Leads só roda com o kill switch ligado.
      await setOrgSettingBool(LEADS_DISTRIBUTION_ENABLED_KEY, body.mode === "leads");
    }
    if ("fallbackDepartmentId" in body) {
      const raw = body.fallbackDepartmentId;
      const id = typeof raw === "string" ? raw.trim() : "";
      if (!id) {
        await deleteOrgSetting(FALLBACK_DEPT_KEY);
      } else {
        // prisma é org-scoped: departamento de outra org não é encontrado.
        const dept = await prisma.department.findUnique({
          where: { id },
          select: { distributionEnabled: true },
        });
        if (!dept) {
          return NextResponse.json(
            { message: "Departamento não encontrado." },
            { status: 400 },
          );
        }
        if (!dept.distributionEnabled) {
          return NextResponse.json(
            {
              message:
                "Ligue a distribuição automática deste departamento antes de usá-lo como destino dos leads sem departamento.",
            },
            { status: 400 },
          );
        }
        await setOrgSetting(FALLBACK_DEPT_KEY, id);
      }
    }

    return NextResponse.json(await readSettings());
  });
}
