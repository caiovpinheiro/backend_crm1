import { NextResponse } from "next/server";

import { requireAuth } from "@/lib/auth-helpers";
import { getSalesForecast } from "@/services/analytics";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/analytics/forecast");

export async function GET(request: Request) {
  try {
    // `requireAuth` passa pela proteção de sobrecarga e pela cota de relatório
    // (`api-cost-class.ts`); `auth()` puro não passava.
    const r = await requireAuth();
    if (!r.ok) return r.response;

    const { searchParams } = new URL(request.url);
    const pipelineIdRaw = searchParams.get("pipelineId");
    const pipelineId =
      pipelineIdRaw && pipelineIdRaw.trim().length > 0
        ? pipelineIdRaw.trim()
        : undefined;

    const data = await getSalesForecast(pipelineId);
    return NextResponse.json(data);
  } catch (e) {
    log.error({ err: e }, "GET falhou");
    return NextResponse.json(
      { message: "Erro ao carregar previsão de vendas." },
      { status: 500 }
    );
  }
}
