import { NextResponse } from "next/server";

import { requireAuth, requirePermission, runInSessionContext } from "@/lib/auth-helpers";
import { getV2Agent } from "@/services/ai-v2/agents";
import { ensureV2AgentSchema } from "@/services/ai-v2/ensure-schema";
import { simulateV2Turn } from "@/services/ai-v2/test-turn";
import { runWithV2Trace } from "@/services/ai-v2/trace";
import { isModelAvailableForOrg } from "@/services/ai-v2/model-catalog";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/ai-agents-v2/[id]/test");

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;
  return runInSessionContext(r.session, async () => {
    try {
      await ensureV2AgentSchema();
      const body = (await request.json()) as {
        userMessage?: string;
        history?: Array<{ role: "user" | "assistant"; content: string }>;
        contactId?: string;
        stage?: "idle" | "confirming" | "identifying" | "active" | "closed";
        themeId?: string | null;
        /** Testar com outro modelo da lista, sem mudar o agente. */
        model?: string;
      };
      const userMessage = body.userMessage?.trim() ?? "oi";
      const history = Array.isArray(body.history) ? body.history : [];
      const contactId = body.contactId?.trim();
      const stage = body.stage ?? "active";
      const agent = await getV2Agent(id, r.session.user.organizationId!);
      if (!agent) return NextResponse.json({ message: "Agente não encontrado." }, { status: 404 });

      const base = agent.draftConfig ?? agent.publishedConfig;
      const otherModel = typeof body.model === "string" && (await isModelAvailableForOrg(r.session.user.organizationId!, body.model)) ? body.model : null;
      const configToTest = otherModel ? { ...base, model: otherModel } : base;
      // Mesmo rastro da produção (passos e fatos do turno só em memória, sem
      // gravar log): a justificativa mostra o que a conferência tirou.
      const result = await runWithV2Trace(() =>
        simulateV2Turn(
          id,
          configToTest,
          userMessage,
          history,
          r.session.user.organizationId!,
          contactId,
          undefined,
          stage,
          typeof body.themeId === "string" ? body.themeId : null,
        ),
      );
      return NextResponse.json(result);
    } catch (err) {
      log.error({ err }, "[POST /api/ai-agents-v2/[id]/test]");
      const raw = err instanceof Error ? err.message : String(err);
      if (raw === "NO_ANTHROPIC_KEY") {
        return NextResponse.json(
          { ok: false, code: "NO_ANTHROPIC_KEY", message: "Para testar um modelo Claude, cadastre a chave Anthropic do agente em Publicação." },
          { status: 400 },
        );
      }
      if (raw === "NO_OPENAI_KEY" || raw.includes("chave OpenAI") || raw.includes("NO_KEY_MSG")) {
        return NextResponse.json(
          { ok: false, code: "NO_OPENAI_KEY", message: "Configure uma chave válida do modelo para testar o agente." },
          { status: 400 },
        );
      }
      return NextResponse.json(
        { message: err instanceof Error ? err.message : "Erro ao testar agente v2." },
        { status: 500 },
      );
    }
  });
}
