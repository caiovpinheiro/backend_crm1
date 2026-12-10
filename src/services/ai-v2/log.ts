/**
 * Gravação do trace por turno da v2.
 * Nenhum domínio de cliente.
 */

import { prisma } from "@/lib/prisma";
import { estimateCostForOrg } from "./model-catalog";
import type { V2Action, V2CRMContext, V2LLMOutput, V2Owner, V2Stage } from "@/lib/ai-v2/types";
import type { V2ActionResult } from "./actions";
import { resolveTurnErrorCode } from "./turn-error";
import { dropLoneSurrogates, takeV2Facts, takeV2TraceForLog } from "./trace";
import { ensureV2AgentSchema } from "./ensure-schema";
import { maskSensitive, maskSensitiveDeep } from "./sensitive";
import { normalizeV2Config } from "@/lib/ai-v2/config";
import { DECISION_NOTE_KEYS, buildV2DecisionRecordSafe, decisionOperationOf, type DecisionInput } from "./decision-record";
import { LINEAGE_SCHEMA_VERSION, isLoadedVersion, resolveLoadedVersion, turnSourceOf, type V2LoadedVersion, type V2TurnSourceBasis } from "./version-lineage";
export async function logV2Turn(args: {
  organizationId: string;
  conversationId: string;
  agentId: string;
  turnId?: string;
  inboundText: string;
  crmContext: V2CRMContext;
  prompt: string;
  llmOutput?: V2LLMOutput;
  executedActions: V2ActionResult[];
  discardedActions: V2Action[];
  reply?: string;
  handoff: boolean;
  closed?: boolean;
  error?: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  owner: V2Owner;
  stage: V2Stage;
  themeId?: string;
  appliedRuleId?: string;
  versionId?: string;
  toolCalls?: unknown[];
  governorStats?: Record<string, unknown>;
}): Promise<void> {
  const trace = takeV2TraceForLog();
  const facts = takeV2Facts() ?? {};
  // Código do erro do turno (coluna `error`). Lido antes de a causa de
  // transferência ser descartada e antes de o fato sair do snapshot.
  const errorCode = resolveTurnErrorCode({ error: args.error, facts: { ...facts, ...(args.handoff ? {} : { handoffCause: undefined }) } });
  // Causa de transferência só vale no turno que transferiu.
  if (!args.handoff) delete facts.handoffCause;
  // Linhagem (E1.1): todo registro sai com rótulo e versão, inclusive os que
  // não passam pela carga do motor (inatividade, agenda, limpeza).
  await completeLineageFacts(facts, args.agentId, args.organizationId);
  // Registro de decisão (E1.4): montado do que o motor anotou; as anotações
  // de montagem não ficam soltas no log.
  facts.decision = buildV2DecisionRecordSafe({
    facts,
    handoff: args.handoff,
    closed: args.closed,
    reply: args.reply,
    error: args.error,
    executedActions: args.executedActions as unknown as DecisionInput["executedActions"],
    discardedActions: args.discardedActions as unknown as DecisionInput["discardedActions"],
    appliedRuleId: args.appliedRuleId,
    llmOutput: args.llmOutput,
    inputTokens: args.inputTokens,
    crmContext: args.crmContext as unknown as DecisionInput["crmContext"],
  });
  for (const k of DECISION_NOTE_KEYS) delete facts[k];
  const model = typeof facts.model === "string" && facts.model ? facts.model : "gpt-4o-mini";
  const maskIdentity = contactIdentityMasker(args.crmContext);
  // DEV não aplica migrations: a coluna `feedback` pode ainda não existir e
  // o create devolveria (RETURNING) todas as colunas do model.
  await ensureV2AgentSchema().catch(() => undefined);
  const costUsd = await estimateCostForOrg(args.organizationId, model, args.inputTokens, args.outputTokens);
  await (prisma as unknown as {
    aISimpleTurnLog: {
      create: (args: { data: Record<string, unknown>; select: { id: true } }) => Promise<unknown>;
    };
  }).aISimpleTurnLog.create({
    // Meio emoji solto (corte de texto em algum ponto do turno) faz o Prisma
    // recusar o JSON e o turno falhar sem resposta (DNAWORK #83167).
    data: mapStringsDeep({
      organizationId: args.organizationId,
      conversationId: args.conversationId,
      agentId: args.agentId,
      turnId: args.turnId ?? null,
      // Log e telas de teste guardam só a versão mascarada: documento,
      // e-mail, senha e cartão do cliente não ficam gravados aqui.
      inboundText: maskSensitive(args.inboundText).text,
      contextSnapshot: mapStringsDeep(maskSensitiveDeep({
        ...(args.crmContext as unknown as Record<string, unknown>),
        ...(args.toolCalls ? { toolCalls: args.toolCalls } : {}),
        ...(args.governorStats ? { governorStats: args.governorStats } : {}),
        ...(trace ? { trace } : {}),
        stage: args.stage,
        owner: args.owner,
        ...(args.themeId ? { themeId: args.themeId } : {}),
        ...(args.appliedRuleId ? { appliedRuleId: args.appliedRuleId } : {}),
        ...(args.closed ? { closed: true } : {}),
        ...(args.versionId ? { versionId: args.versionId } : {}),
        ...(Object.keys(facts).length > 0 ? { facts } : {}),
      }), maskIdentity),
      prompt: maskIdentity(maskSensitive(args.prompt).text),
      llmOutput: maskSensitiveDeep(args.llmOutput ?? null) as Record<string, unknown> | null,
      executedActions: maskSensitiveDeep(args.executedActions) as unknown as Record<string, unknown>,
      discardedActions: maskSensitiveDeep(args.discardedActions) as unknown as Record<string, unknown>,
      reply: args.reply ? maskSensitive(args.reply).text : null,
      handoff: args.handoff,
      // Só código estruturado: nada de texto de cliente nem de exceção.
      error: errorCode,
      latencyMs: args.latencyMs,
      inputTokens: args.inputTokens,
      outputTokens: args.outputTokens,
      // Extra fields não colunados; persistidos em JSON no contextSnapshot ou podemos usar coluna adicional.
      // Colocamos metadados em contextSnapshot para manter compatibilidade.
    } as Record<string, unknown>, dropLoneSurrogates),
    select: { id: true },
  });
}

/**
 * Garante `facts.source` (produção ou teste), `facts.sourceBasis`,
 * `facts.loadedVersion` e a operação da decisão (`facts.decisionOperation`, E1.4). O que o motor anotou no turno vale; o que falta é
 * resolvido aqui pela configuração vigente do agente do registro, com a
 * origem declarada (`agent_config_at_log`, `resolved_at_log`). Nunca lança.
 */
export async function completeLineageFacts(
  facts: Record<string, unknown>,
  agentId: string,
  organizationId: string,
  db: unknown = prisma,
): Promise<void> {
  const hasSource = facts.source === "production" || facts.source === "test";
  const hasVersion = isLoadedVersion(facts.loadedVersion);
  const hasOperation = !!facts.decisionOperation && typeof facts.decisionOperation === "object";
  if (hasSource) facts.sourceBasis = "turn" satisfies V2TurnSourceBasis;
  if (hasSource && hasVersion && hasOperation) return;

  let rawConfig: unknown;
  let loaded = false;
  try {
    const row = await (db as {
      aIAgentConfig: {
        findFirst: (a: { where: { id: string; organizationId: string }; select: { simpleConfig: true } }) => Promise<{ simpleConfig: unknown } | null>;
      };
    }).aIAgentConfig.findFirst({ where: { id: agentId, organizationId }, select: { simpleConfig: true } });
    if (row?.simpleConfig) {
      rawConfig = row.simpleConfig;
      loaded = true;
    }
  } catch {
    loaded = false;
  }

  if (!hasSource) {
    let source: "production" | "test" = "test";
    let basis: V2TurnSourceBasis = "fallback_unresolved";
    if (loaded) {
      try {
        source = turnSourceOf(normalizeV2Config(rawConfig));
        basis = "agent_config_at_log";
      } catch {
        source = "test";
        basis = "fallback_unresolved";
      }
    }
    facts.source = source;
    facts.sourceBasis = basis;
  }
  if (!hasOperation) {
    let operation = decisionOperationOf(null);
    if (loaded) {
      try {
        operation = decisionOperationOf(normalizeV2Config(rawConfig));
      } catch {
        operation = decisionOperationOf(null);
      }
    }
    facts.decisionOperation = operation;
  }
  if (!hasVersion) {
    facts.loadedVersion = loaded
      ? await resolveLoadedVersion({ agentId, organizationId, rawConfig, basis: "resolved_at_log", db })
      : {
          schemaVersion: LINEAGE_SCHEMA_VERSION,
          agentId,
          versionId: null,
          versionNumber: null,
          match: "lookup_failed",
          latestVersionNumber: null,
          basis: "resolved_at_log",
        } satisfies V2LoadedVersion;
  }
}

/**
 * Nome e telefone do contato saem do contexto e do prompt gravados. O texto
 * da conversa (mensagem e resposta) fica: a tela de testes mostra, e ele já
 * está nas mensagens da conversa.
 */
export function contactIdentityMasker(ctx: V2CRMContext): (s: string) => string {
  const raw = (ctx.contactRaw ?? {}) as Record<string, unknown>;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const phone = typeof raw.phone === "string" ? raw.phone.replace(/\D/g, "") : "";
  const names = [...new Set([name, ...name.split(/\s+/)].filter((n) => n.length >= 3))].sort((a, b) => b.length - a.length);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameRe = names.length > 0 ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.map(escape).join("|")})(?![\\p{L}\\p{N}])`, "giu") : null;
  const phoneTail = phone.length >= 8 ? phone.slice(-8) : "";
  return (s: string) => {
    let out = nameRe ? s.replace(nameRe, "[nome]") : s;
    if (phoneTail) out = out.replace(/\(?\+?\d[\d\s().-]{6,}\d/g, (m) => (m.replace(/\D/g, "").endsWith(phoneTail) ? "[telefone]" : m));
    return out;
  };
}

function mapStringsDeep<T>(value: T, f: (s: string) => string): T {
  if (typeof value === "string") return f(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => mapStringsDeep(v, f)) as unknown as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = mapStringsDeep(v, f);
    return out as T;
  }
  return value;
}

export async function listV2TurnLogs(args: {
  organizationId: string;
  agentId: string;
  conversationId?: string;
  take?: number;
  skip?: number;
}) {
  return (prisma as unknown as {
    aISimpleTurnLog: {
      findMany: (args: {
        where: Record<string, unknown>;
        orderBy: { createdAt: "desc" };
        take?: number;
        skip?: number;
      }) => Promise<unknown[]>;
    };
  }).aISimpleTurnLog.findMany({
    where: {
      organizationId: args.organizationId,
      agentId: args.agentId,
      ...(args.conversationId ? { conversationId: args.conversationId } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: args.take ?? 50,
    skip: args.skip ?? 0,
  });
}
