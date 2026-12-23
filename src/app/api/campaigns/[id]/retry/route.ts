import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { requirePermission } from "@/lib/authz";
import { getLogger } from "@/lib/logger";
import {
  CampaignRetryError,
  createCampaignRetryTag,
  getCampaignRetrySummary,
} from "@/services/campaign-retry";

const log = getLogger("api/campaigns/[id]/retry");

type Ctx = { params: Promise<{ id: string }> };

function errorResponse(e: unknown, fallback: string) {
  if (e instanceof CampaignRetryError) {
    return NextResponse.json({ message: e.message }, { status: e.status });
  }
  return NextResponse.json(
    { message: e instanceof Error ? e.message : fallback },
    { status: 500 },
  );
}

/** Resumo dos erros da campanha para o "Refazer". */
export async function GET(_request: Request, { params }: Ctx) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "campaign:view");
    if (denied) return denied;
    try {
      const { id } = await params;
      return NextResponse.json(await getCampaignRetrySummary(id));
    } catch (e: unknown) {
      if (!(e instanceof CampaignRetryError)) log.error({ err: e }, "GET falhou");
      return errorResponse(e, "Erro ao resumir os erros da campanha.");
    }
  });
}

/** Põe a tag de erro nos contatos que podem receber de novo. */
export async function POST(_request: Request, { params }: Ctx) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "campaign:create");
    if (denied) return denied;
    try {
      const { id } = await params;
      return NextResponse.json(await createCampaignRetryTag(id), { status: 201 });
    } catch (e: unknown) {
      if (!(e instanceof CampaignRetryError)) log.error({ err: e }, "POST falhou");
      return errorResponse(e, "Erro ao preparar o reenvio.");
    }
  });
}
