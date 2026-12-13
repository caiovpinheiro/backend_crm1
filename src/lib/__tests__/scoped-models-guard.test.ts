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
 * As exceções marcadas "revisar" são dívida conhecida (relatório de
 * auditoria, Etapa 1): acesso hoje protegido por checagem manual (sala,
 * conversa, papel) ou só usado por worker/admin com `prismaBase`. Entrar no
 * set exige revisar os callsites (worker sem contexto passaria a lançar).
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
  // Revisar (dívida de defesa em profundidade — ver docs/lancamento-saas).
  FieldLayoutConfig: "revisar",
  RoleStageGrant: "revisar (RBAC; acesso via role da org)",
  RolePipelineGrant: "revisar (RBAC; acesso via role da org)",
  RoleFieldGrant: "revisar (RBAC; acesso via role da org)",
  PinnedMessage: "revisar (gate por requireConversationAccess)",
  QuickReplyGroup: "revisar",
  DistributionLeadsParticipant: "revisar (worker de distribuição)",
  DistributionLeadsSlot: "revisar (worker de distribuição)",
  DistributionLeadsAssignment: "revisar (worker de distribuição)",
  DistributionLeadsExecution: "revisar (worker de distribuição)",
  AIAgentConfigVersion: "revisar",
  AgentTemplate: "revisar",
  AISimpleConversationState: "revisar (motor IA, org explícita)",
  AISimpleTurnLog: "revisar (motor IA, org explícita)",
  AIV2PendingInteractive: "revisar (motor IA, org explícita)",
  AIV2KnowledgeGap: "revisar",
  AIAgentSurveyResponse: "revisar",
  StudentAcademicRecord: "revisar (módulo acadêmico)",
  AcademicImportHistory: "revisar (módulo acadêmico)",
  TeamChatMessageAnchor: "revisar (gate por membro da sala)",
  TeamChatMessageForward: "revisar (gate por membro da sala)",
  ConversationCoverageEpisode: "revisar",
  ConversationCsat: "revisar",
  DealConversationOutcome: "revisar",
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
