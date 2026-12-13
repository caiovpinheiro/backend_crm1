/**
 * Etapa 1 — guarda estática do isolamento por organização.
 *
 * Todo model do Prisma com coluna `organizationId` precisa estar em
 * `SCOPED_MODELS` (`src/lib/prisma.ts`, a extension injeta/filtra a org) OU
 * nesta lista de exceções, com o motivo. Model novo com `organizationId`
 * fora dos dois quebra este teste: a decisão passa a ser explícita, em vez
 * de o model nascer sem filtro de tenant (foi assim que `TeamChatWorkItem`
 * ficou lendo itens de outra org — bloqueador B5).
 *
 * Cada exceção foi revisada na Etapa 1.1 (call sites conferidos): acesso
 * protegido por org explícita, checagem manual (sala, conversa, papel) ou
 * só por worker/admin com `prismaBase`. Entrar no set exige rever os call
 * sites (chamada sem contexto passaria a lançar).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..", "..");

const EXEMPT: Record<string, string> = {
  // Globais / identidade — filtrados manualmente por desenho.
  User: "global por desenho (login/JWT); rotas filtram via userOrgFilter",
  OrganizationFeatureFlag: "lido por super-admin e por flag-check com org explícita",
  OrganizationSubscription: "billing, só webhook Stripe/super-admin",
  UsageRecord: "billing (medidor), org explícita",
  OrgNumberCounter: "contador interno de números por org (public-id)",
  // Infra / filas / auditoria — gravados por worker com org explícita.
  AuditLog: "auditoria; escrita com org explícita, leitura filtrada",
  DataRequest: "LGPD; fluxo admin com org explícita",
  BackfillCheckpoint: "script/infra",
  ActivityOutbox: "outbox de worker, org explícita",
  MetaWebhookEvent: "webhook sem org resolvida (prismaBase)",
  AutomationSessionExpiryClaim: "claim de worker",
  AutomationActivityScheduleClaim: "claim de worker",
  AutomationRoundRobinState: "estado de worker",
  McpConnection: "OAuth MCP, binding próprio por token",
  McpToken: "OAuth MCP, binding próprio por token",
  McpAuditLog: "auditoria MCP",
  AiInboundSkip: "telemetria do motor IA, org explícita",
  // Revisados na Etapa 1.1 (sem exposição; candidatos a escopo como defesa
  // em profundidade — ver docs/lancamento-saas/plano-etapas.md).
  FieldLayoutConfig: "todo where já leva organizationId (Etapa 1.1)",
  RoleStageGrant: "só create aninhado sob Role escopado; já grava organizationId (Etapa 1.1)",
  RolePipelineGrant: "só create aninhado sob Role escopado; já grava organizationId (Etapa 1.1)",
  RoleFieldGrant: "só create aninhado sob Role escopado; já grava organizationId (Etapa 1.1)",
  PinnedMessage: "rotas com requireConversationAccess; chave composta por conversa (Etapa 1.1)",
  QuickReplyGroup: "todo where já leva organizationId ou id de busca escopada (Etapa 1.1)",
  AIAgentConfigVersion: "lido após getV2Agent(org) ou com organizationId explícito (Etapa 1.1)",
  AgentTemplate: "sem chamada direta via prisma (Etapa 1.1)",
  AISimpleConversationState: "motor IA em withSystemContext; ids de conversa escopada (Etapa 1.1)",
  AISimpleTurnLog: "motor IA em withSystemContext; gravado com org da conversa (Etapa 1.1)",
  AIV2PendingInteractive: "sem chamada direta via prisma (Etapa 1.1)",
  AIV2KnowledgeGap: "org explícita (onboarding do motor) (Etapa 1.1)",
  AIAgentSurveyResponse: "org explícita (survey do motor) (Etapa 1.1)",
  StudentAcademicRecord: "toda consulta passa organizationId; ETL em withSystemContext (Etapa 1.1)",
  AcademicImportHistory: "toda consulta passa organizationId (Etapa 1.1)",
  TeamChatMessageAnchor: "ids de mensagens/salas escopadas; gate por membro (Etapa 1.1)",
  TeamChatMessageForward: "ids de mensagens escopadas; respondForward exige membro e dá 404 fora da org (Etapa 1.1)",
  ConversationCoverageEpisode: "só SQL cru com org (coverage/shadow) (Etapa 1.1)",
  ConversationCsat: "prismaBase com org explícita; chamadas escopadas usam ids escopados (Etapa 1.1)",
  DealConversationOutcome: "prismaBase com org explícita (Etapa 1.1)",
};

function modelsWithOrganizationId(): string[] {
  const schema = readFileSync(join(ROOT, "prisma", "schema.prisma"), "utf8");
  const out: string[] = [];
  for (const m of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    if (/^\s+organizationId\s+String/m.test(m[2])) out.push(m[1]);
  }
  return out;
}

function scopedModels(): Set<string> {
  const src = readFileSync(join(ROOT, "src", "lib", "prisma.ts"), "utf8");
  const block = src.split("const SCOPED_MODELS")[1]?.split("]);")[0] ?? "";
  return new Set([...block.matchAll(/^\s+"(\w+)",/gm)].map((m) => m[1]));
}

describe("SCOPED_MODELS — todo model com organizationId tem decisão explícita", () => {
  const withOrg = modelsWithOrganizationId();
  const scoped = scopedModels();

  it("o parser enxerga o schema e o set", () => {
    expect(withOrg.length).toBeGreaterThan(100);
    expect(scoped.size).toBeGreaterThan(100);
  });

  it("nenhum model com organizationId fica fora do set sem exceção registrada", () => {
    const missing = withOrg.filter((m) => !scoped.has(m) && !(m in EXEMPT));
    expect(missing).toEqual([]);
  });

  it("exceção não pode estar também no set (lista morta)", () => {
    expect(Object.keys(EXEMPT).filter((m) => scoped.has(m))).toEqual([]);
  });

  it("itens de trabalho do chat de equipe estão escopados (B5)", () => {
    for (const m of ["TeamChatWorkItem", "TeamChatWorkItemEntry", "TeamChatWorkItemEntryRevision"]) {
      expect(scoped.has(m)).toBe(true);
    }
  });
});
