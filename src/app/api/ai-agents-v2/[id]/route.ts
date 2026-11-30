import { NextResponse } from "next/server";

import { requireAuth, requirePermission, runInSessionContext } from "@/lib/auth-helpers";
import { reindexFailedKnowledgeDocs } from "@/services/ai/knowledge-docs";
import { prisma } from "@/lib/prisma";
import { ActivationNeedsChannelError, ActivationNeedsPublishedVersionError, ConfigViaPutRefusedError, getV2Agent, updateV2Agent, deleteV2Agent } from "@/services/ai-v2/agents";
import { ensureV2AgentSchema } from "@/services/ai-v2/ensure-schema";
import { AUDIT_EVENTS, writeConfigAuditSafe } from "@/services/ai-v2/publish-guard";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/ai-agents-v2/[id]");

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;

  try {
    await ensureV2AgentSchema();
    const orgId = r.session.user.organizationId!;
    log.info({ id, orgId, userId: r.session.user.id }, "[GET /api/ai-agents-v2/[id]] requisição");
    const agent = await getV2Agent(id, orgId);
    if (!agent) return NextResponse.json({ message: "Agente não encontrado." }, { status: 404 });
    return NextResponse.json({
      ...agent,
      config: agent.draftConfig ?? agent.publishedConfig,
    });
  } catch (err) {
    log.error({ err }, "[GET /api/ai-agents-v2/[id]] falhou");
    return NextResponse.json(
      { message: err instanceof Error ? err.message : "Erro ao buscar agente v2." },
      { status: 500 },
    );
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;

  try {
    await ensureV2AgentSchema();
    const body = (await request.json()) as {
      name?: string;
      active?: boolean;
      config?: unknown;
      openaiApiKey?: string | null;
      anthropicApiKey?: string | null;
      voiceApiKey?: string | null;
      confirmAnyChannel?: boolean;
    };
    const orgId = r.session.user.organizationId!;
    // A configuração publicada só muda por rascunho → publicação (versão,
    // validadores e trilha). O PUT aceita nome, estado e chaves.
    if (body && typeof body === "object" && "config" in body) {
      const err = new ConfigViaPutRefusedError();
      log.warn({ id, orgId, userId: r.session.user.id, code: err.code }, "[PUT /api/ai-agents-v2/[id]] config recusada");
      await writeConfigAuditSafe(prisma, {
        organizationId: orgId,
        agentId: id,
        userId: r.session.user.id,
        event: AUDIT_EVENTS.putRefused,
        diff: [{ field: "reason", after: err.code }],
      });
      return NextResponse.json({ message: err.message, code: err.code }, { status: 400 });
    }
    const agent = await updateV2Agent(id, orgId, body, r.session.user.id);
    // Chave nova: os materiais que falharam por falta dela voltam a indexar.
    const savedKey = [body.openaiApiKey, body.anthropicApiKey].some((k) => typeof k === "string" && k.trim() !== "");
    if (savedKey) {
      void runInSessionContext(r.session, () => reindexFailedKnowledgeDocs(id)).catch((err) => {
        log.warn({ err, id }, "[PUT /api/ai-agents-v2/[id]] reindexação dos materiais falhou");
      });
    }
    return NextResponse.json(agent);
  } catch (err) {
    // Ligar sem número escolhido: a tela pede a confirmação e reenvia.
    if (err instanceof ActivationNeedsChannelError || err instanceof ActivationNeedsPublishedVersionError) {
      return NextResponse.json({ message: err.message, code: err.code }, { status: 409 });
    }
    if (err instanceof ConfigViaPutRefusedError) {
      return NextResponse.json({ message: err.message, code: err.code }, { status: 400 });
    }
    log.error({ err }, "[PUT /api/ai-agents-v2/[id]] falhou");
    return NextResponse.json(
      { message: err instanceof Error ? err.message : "Erro ao atualizar agente v2." },
      { status: 500 },
    );
  }
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;

  try {
    await deleteV2Agent(id, r.session.user.organizationId!);
    return NextResponse.json({ ok: true });
  } catch (err) {
    log.error({ err }, "[DELETE /api/ai-agents-v2/[id]] falhou");
    return NextResponse.json(
      { message: err instanceof Error ? err.message : "Erro ao deletar agente v2." },
      { status: 500 },
    );
  }
}
