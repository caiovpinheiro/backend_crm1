/**
 * Integração Postgres da publicação sem bypass (E0.2).
 *
 * Só corre contra Postgres **local** (localhost / 127.0.0.1), com dados
 * sintéticos; DATABASE_URL remota ou ausente → skip. Skip ≠ validado.
 *
 * Prova no banco real o que os testes com mock não provam:
 *  - `SELECT … FOR UPDATE` serializa publicações simultâneas (versões 1 e 2,
 *    sem colisão de número);
 *  - rascunho alterado entre validar e gravar → recusa, nada gravado;
 *  - falha forçada na trilha desfaz a publicação inteira;
 *  - quebra de vidro é de uso único sob concorrência;
 *  - a consulta das tabelas referenciáveis roda no schema real e acha id de
 *    outra organização (e não acha o da própria);
 *  - rota de publicação com validadores reais: referência a outra org → 409
 *    crítico mesmo com força, e a recusa fica na trilha.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  hostnameFromConnectionUrl,
  isDigitalOceanManagedHost,
} from "@/lib/warn-public-do-managed-hosts";

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const LOCAL = isSafeLocalPostgres(process.env.DATABASE_URL);
const suffix = randomBytes(4).toString("hex");

const session = { user: { id: "", organizationId: "", isSuperAdmin: false, email: null as string | null } };

// Só a sessão e a checagem de permissão são simuladas; banco, validadores e
// serviço são os reais.
vi.mock("@/lib/auth-helpers", async () => {
  const { enterRequestContext, runWithContext } = await import("@/lib/request-context");
  return {
    // Como o real (`auth-helpers.ts`): ativa o contexto da org para o handler.
    requireAuth: async () => {
      enterRequestContext({ organizationId: session.user.organizationId, userId: session.user.id, isSuperAdmin: false });
      return { ok: true, session };
    },
    requirePermission: async () => null,
    runInSessionContext: (s: typeof session, fn: () => unknown) =>
      runWithContext({ organizationId: s.user.organizationId, userId: s.user.id, isSuperAdmin: false }, fn),
  };
});
vi.mock("@/lib/authz", () => ({ checkPermission: async () => true }));

describe.skipIf(!LOCAL)("publicação sem bypass (Postgres local)", () => {
  let orgA = "";
  let orgB = "";
  let author = "";
  let agentId = "";
  let deptA = "";
  let deptB = "";

  const ctx = <T,>(fn: () => Promise<T>) =>
    import("@/lib/request-context").then(({ runWithContext }) =>
      runWithContext({ organizationId: orgA, userId: author, isSuperAdmin: false }, fn) as Promise<T>,
    );
  const base = () => import("@/lib/prisma-base").then((m) => m.prismaBase as any);

  async function setDraft(config: Record<string, unknown>) {
    const db = await base();
    await db.$executeRawUnsafe(
      `UPDATE "ai_agent_configs" SET "draftConfig" = $1::jsonb, "draftVersion" = "draftVersion" + 1 WHERE id = $2`,
      JSON.stringify(config),
      agentId,
    );
  }
  async function counts() {
    const db = await base();
    const versions = await db.aIAgentConfigVersion.count({ where: { agentId } });
    const audits = await db.aIAgentConfigAudit.groupBy({ by: ["source"], where: { agentId }, _count: { _all: true } });
    return { versions, audits: Object.fromEntries(audits.map((a: { source: string; _count: { _all: number } }) => [a.source, a._count._all])) as Record<string, number> };
  }

  beforeAll(async () => {
    const db = await base();
    orgA = (await db.organization.create({ data: { name: `E02 A ${suffix}`, slug: `e02-a-${suffix}` }, select: { id: true } })).id;
    orgB = (await db.organization.create({ data: { name: `E02 B ${suffix}`, slug: `e02-b-${suffix}` }, select: { id: true } })).id;
    author = (await db.user.create({ data: { name: "Autor sintético", email: `autor-${suffix}@e02.test`, organizationId: orgA }, select: { id: true } })).id;
    const aiUser = (await db.user.create({ data: { name: "Agente sintético", email: `agente-${suffix}@ai.local`, organizationId: orgA, type: "AI" }, select: { id: true } })).id;
    deptA = (await db.department.create({ data: { organizationId: orgA, name: "Depto A" }, select: { id: true } })).id;
    deptB = (await db.department.create({ data: { organizationId: orgB, name: "Depto B" }, select: { id: true } })).id;
    const config = { name: "Agente sintético", tone: "cordial", handoff: { defaultDestination: { type: "department", id: deptA } } };
    agentId = (
      await db.aIAgentConfig.create({
        data: { organizationId: orgA, userId: aiUser, engine: "simple", active: false, systemPromptTemplate: "", simpleConfig: config, draftConfig: config },
        select: { id: true },
      })
    ).id;
    session.user.id = author;
    session.user.organizationId = orgA;
  });

  afterAll(async () => {
    if (!orgA) return;
    const db = await base();
    await db.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
  });

  it("publica com versão e trilha com autor, na mesma transação", async () => {
    const { publishV2AgentVersion } = await import("../agents");
    const r = await ctx(() => publishV2AgentVersion(agentId, orgA, author, { comment: "primeira" }));
    expect(r.versionNumber).toBe(1);
    const db = await base();
    const v = await db.aIAgentConfigVersion.findFirst({ where: { agentId, versionNumber: 1 } });
    expect(v.createdById).toBe(author);
    const a = await db.aIAgentConfigAudit.findFirst({ where: { agentId, source: "publish" } });
    expect(a.userId).toBe(author);
  });

  it("duas publicações simultâneas viram fila: versões 2 e 3, sem colisão", async () => {
    const { publishV2AgentVersion } = await import("../agents");
    const results = await Promise.allSettled([
      ctx(() => publishV2AgentVersion(agentId, orgA, author, { comment: "a" })),
      ctx(() => publishV2AgentVersion(agentId, orgA, author, { comment: "b" })),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const numbers = results.map((r) => (r as PromiseFulfilledResult<{ versionNumber: number }>).value.versionNumber).sort();
    expect(numbers).toEqual([2, 3]);
    expect((await counts()).versions).toBe(3);
  });

  it("rascunho alterado entre validar e gravar: recusa, nada gravado", async () => {
    const { loadV2AgentPublishSnapshot, publishV2AgentVersion, DraftChangedSinceValidationError } = await import("../agents");
    const snap = await ctx(() => loadV2AgentPublishSnapshot(agentId, orgA));
    const before = await counts();
    await setDraft({ name: "Agente sintético", tone: "mudou depois da validação" });
    await expect(ctx(() => publishV2AgentVersion(agentId, orgA, author, { expectedDraftVersion: snap!.draftVersion }))).rejects.toBeInstanceOf(DraftChangedSinceValidationError);
    expect(await counts()).toEqual(before);
  });

  it("falha forçada na trilha desfaz a publicação inteira", async () => {
    const { publishV2AgentVersion } = await import("../agents");
    const db = await base();
    const before = await counts();
    const published = (await db.aIAgentConfig.findUnique({ where: { id: agentId }, select: { simpleConfig: true } })).simpleConfig;
    await setDraft({ name: "Agente sintético", tone: "não pode ir ao ar" });
    await db.$executeRawUnsafe(`ALTER TABLE "ai_agent_config_audits" ADD CONSTRAINT e02_force_fail CHECK (source <> 'publish') NOT VALID`);
    try {
      await expect(ctx(() => publishV2AgentVersion(agentId, orgA, author))).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE "ai_agent_config_audits" DROP CONSTRAINT e02_force_fail`);
    }
    expect(await counts()).toEqual(before);
    const after = (await db.aIAgentConfig.findUnique({ where: { id: agentId }, select: { simpleConfig: true } })).simpleConfig;
    expect(after).toEqual(published);
  });

  it("quebra de vidro é de uso único, mesmo com duas publicações simultâneas", async () => {
    const { publishV2AgentVersion, BreakGlassRequiredError } = await import("../agents");
    const { openPublishBreakGlass } = await import("../publish-guard");
    await ctx(() => openPublishBreakGlass({ organizationId: orgA, agentId, userId: author, category: "destino_removido", note: "", minutes: 5 }));
    const results = await Promise.allSettled([
      ctx(() => publishV2AgentVersion(agentId, orgA, author, { breakGlass: { flexibleCodes: ["destino_desligado"] } })),
      ctx(() => publishV2AgentVersion(agentId, orgA, author, { breakGlass: { flexibleCodes: ["destino_desligado"] } })),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(BreakGlassRequiredError);
    expect((await counts()).audits.break_glass_used).toBe(1);
  });

  it("consulta das tabelas referenciáveis roda no schema real e acha só o id da outra organização", async () => {
    const { crossOrgReferenceFindings } = await import("../publish-guard");
    const foreign = await crossOrgReferenceFindings(orgA, agentId, { handoff: { defaultDestination: { type: "department", id: deptB } } });
    expect(foreign).toHaveLength(1);
    expect(foreign[0]).toMatchObject({ code: "referencia_outra_organizacao", path: "handoff.defaultDestination.id", evidence: "departamento" });
    const own = await crossOrgReferenceFindings(orgA, agentId, { handoff: { defaultDestination: { type: "department", id: deptA } }, x: agentId });
    expect(own).toEqual([]);
  });

  it("rota com validadores reais: referência a outra org → 409 crítico mesmo com força; recusa na trilha", async () => {
    const { POST } = await import("@/app/api/ai-agents-v2/[id]/publish/route");
    await setDraft({ name: "Agente sintético", tone: "cordial", handoff: { defaultDestination: { type: "department", id: deptB } } });
    const before = await counts();
    const res = await POST(new Request(`http://x/api/ai-agents-v2/${agentId}/publish?force=1`, { method: "POST", body: "{}" }), { params: Promise.resolve({ id: agentId }) });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.breakGlass).toEqual({ allowed: false });
    expect(body.criticalFindings.map((f: { code: string }) => f.code)).toContain("referencia_outra_organizacao");
    const after = await counts();
    expect(after.versions).toBe(before.versions);
    expect(after.audits.publish_refused).toBe((before.audits.publish_refused ?? 0) + 1);
  });

  it("PUT com config: 400 e recusa na trilha; nada muda na publicada", async () => {
    const { PUT } = await import("@/app/api/ai-agents-v2/[id]/route");
    const db = await base();
    const published = (await db.aIAgentConfig.findUnique({ where: { id: agentId }, select: { simpleConfig: true } })).simpleConfig;
    const res = await PUT(new Request(`http://x/api/ai-agents-v2/${agentId}`, { method: "PUT", body: JSON.stringify({ config: { name: "X", tone: "bypass" } }) }), { params: Promise.resolve({ id: agentId }) });
    expect(res.status).toBe(400);
    expect((await counts()).audits.put_refused).toBe(1);
    const after = (await db.aIAgentConfig.findUnique({ where: { id: agentId }, select: { simpleConfig: true } })).simpleConfig;
    expect(after).toEqual(published);
  });
});
