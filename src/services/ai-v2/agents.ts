/**
 * Serviço de CRUD de agentes v2.
 * Nenhum domínio de cliente.
 */

import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { costForUsage, resolveModelPrice, type ModelPriceSource } from "@/lib/ai-v2/model-catalog";
import { getModelPriceForOrg } from "./model-catalog";
import { nextUserNumber } from "@/lib/public-id";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import {
  blankPreset,
  listV2Presets,
  normalizeV2Config,
  validateV2Config,
} from "@/lib/ai-v2/config";
import { anthropicKeyFields, openaiKeyFields } from "@/services/ai-v2/agent-key";
import { getLogger } from "@/lib/logger";
import { agentVoiceKeyHint, saveAgentVoiceKey, voiceKeyFields } from "./voice";
import { AUDIT_EVENTS, findActiveBreakGlass, writeConfigAudit, writeConfigAuditSafe, type AuditDiffEntry } from "./publish-guard";

const log = getLogger("ai-v2.agents");

export type V2AgentListItem = {
  id: string;
  /** Usuário IA do agente: alvo de transferências e atribuições. */
  userId: string;
  name: string;
  flow: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
  /** 0 = nunca publicado. */
  lastVersionNumber: number;
  hasUnpublishedChanges: boolean;
  channelCount: number;
  /** Números da fase de teste (0 = atende todo mundo). */
  testPhoneCount: number;
  autonomyMode: string;
  themeCount: number;
  conversationsToday: number;
  handoffsToday: number;
  /** Modelo em uso (rascunho, senão publicado). */
  model: string;
  /** Tokens de hoje (fuso de Brasília). */
  inputTokensToday: number;
  outputTokensToday: number;
  /** Gasto estimado de hoje, US$, pelo preço do modelo para a organização. */
  costTodayUsd: number;
  /** "unknown": modelo sem preço; o gasto usa o teto do provedor. */
  costPriceSource: ModelPriceSource;
};

function formatZodIssues(error: z.ZodError): string {
  return (error as any).issues.map((e: { path: (string | number)[]; message: string }) => `${e.path.join(".")}: ${e.message}`).join("; ");
}

/** Meia-noite de hoje no horário de Brasília (sem horário de verão desde 2019). */
function startOfTodayBrazil(now = new Date()): Date {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return new Date(`${day}T00:00:00-03:00`);
}

/** Conversas atendidas e transferências de hoje, por agente. Falha não derruba a lista. */
type TodayStats = { conversations: number; handoffs: number; inputTokens: number; outputTokens: number };

async function todayStats(organizationId: string, agentIds: string[]): Promise<Map<string, TodayStats>> {
  const out = new Map<string, TodayStats>();
  const empty = (): TodayStats => ({ conversations: 0, handoffs: 0, inputTokens: 0, outputTokens: 0 });
  if (agentIds.length === 0) return out;
  try {
    const since = startOfTodayBrazil();
    const where = { organizationId, agentId: { in: agentIds }, createdAt: { gte: since } };
    const db = prisma as any;
    const [perConversation, handoffs, tokens] = await Promise.all([
      db.aISimpleTurnLog.groupBy({ by: ["agentId", "conversationId"], where }) as Promise<Array<{ agentId: string }>>,
      db.aISimpleTurnLog.groupBy({ by: ["agentId"], where: { ...where, handoff: true }, _count: { _all: true } }) as Promise<
        Array<{ agentId: string; _count: { _all: number } }>
      >,
      (db.aISimpleTurnLog.groupBy({ by: ["agentId"], where, _sum: { inputTokens: true, outputTokens: true } }) as Promise<
        Array<{ agentId: string; _sum?: { inputTokens: number | null; outputTokens: number | null } }>
      >).catch(() => []),
    ]);
    for (const r of perConversation) {
      const cur = out.get(r.agentId) ?? empty();
      cur.conversations += 1;
      out.set(r.agentId, cur);
    }
    for (const r of handoffs) {
      const cur = out.get(r.agentId) ?? empty();
      cur.handoffs = r._count._all;
      out.set(r.agentId, cur);
    }
    for (const r of tokens ?? []) {
      const cur = out.get(r.agentId) ?? empty();
      cur.inputTokens = r._sum?.inputTokens ?? 0;
      cur.outputTokens = r._sum?.outputTokens ?? 0;
      out.set(r.agentId, cur);
    }
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : err },
      "[listV2Agents] números de hoje indisponíveis",
    );
  }
  return out;
}

export async function listV2Agents(organizationId: string): Promise<V2AgentListItem[]> {
  const rows: Array<{
    id: string;
    active: boolean;
    createdAt: Date;
    updatedAt: Date;
    simpleConfig: unknown;
    draftConfig: unknown;
    user: { id: string; name: string };
  }> = await (prisma as any).aIAgentConfig.findMany({
    where: { organizationId, engine: "simple" },
    orderBy: { updatedAt: "desc" },
    include: { user: { select: { id: true, name: true } } },
  });
  const ids = rows.map((r) => r.id);
  const [versions, stats] = await Promise.all([
    ids.length
      ? ((prisma as any).aIAgentConfigVersion.groupBy({
          by: ["agentId"],
          where: { organizationId, agentId: { in: ids } },
          _max: { versionNumber: true },
        }) as Promise<Array<{ agentId: string; _max: { versionNumber: number | null } }>>)
      : Promise.resolve([]),
    todayStats(organizationId, ids),
  ]);
  const lastVersion = new Map(versions.map((v) => [v.agentId, v._max.versionNumber ?? 0]));

  const items = rows.map((r) => {
    // Uma config malformada (schema antigo, agente de teste abandonado) não
    // pode derrubar a listagem inteira da org — loga e cai pro default.
    const parse = (raw: unknown, label: string): V2AgentConfig | null => {
      if (!raw) return null;
      try {
        return normalizeV2Config(raw);
      } catch (err) {
        log.error(
          { label, agentId: r.id, err: err instanceof z.ZodError ? formatZodIssues(err) : err },
          "[listV2Agents] config invalida",
        );
        return null;
      }
    };
    const published = parse(r.simpleConfig, "simpleConfig");
    const draft = parse(r.draftConfig, "draftConfig");
    const current = draft ?? published;
    const today = stats.get(r.id);
    return {
      id: r.id,
      userId: r.user?.id ?? "",
      name: r.user?.name ?? "",
      flow: published?.flow ?? "full",
      active: r.active,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastVersionNumber: lastVersion.get(r.id) ?? 0,
      hasUnpublishedChanges: Boolean(draft && published && !configsEqual(published, draft)),
      channelCount: (current?.channelIds ?? []).length,
      testPhoneCount: (current?.allowedPhoneNumbers ?? []).length,
      autonomyMode: current?.autonomyMode ?? "suggest",
      themeCount: (current?.themes ?? []).length,
      conversationsToday: today?.conversations ?? 0,
      handoffsToday: today?.handoffs ?? 0,
      model: current?.model ?? "gpt-4o-mini",
      inputTokensToday: today?.inputTokens ?? 0,
      outputTokensToday: today?.outputTokens ?? 0,
      costTodayUsd: 0,
      costPriceSource: "builtin" as V2AgentListItem["costPriceSource"],
    };
  });

  // Gasto de hoje pelo preço do modelo para a organização (sem preço: teto do provedor).
  await Promise.all(
    items.map(async (it) => {
      const price = await getModelPriceForOrg(organizationId, it.model).catch(() => resolveModelPrice(it.model));
      it.costPriceSource = price.source;
      it.costTodayUsd = Number(costForUsage(price, it.inputTokensToday, it.outputTokensToday).toFixed(4));
    }),
  );
  return items;
}

export type V2AgentDetail = {
  id: string;
  name: string;
  active: boolean;
  publishedConfig: V2AgentConfig;
  draftConfig?: V2AgentConfig;
  /** True se existe rascunho e ele difere da config publicada. */
  hasUnpublishedChanges: boolean;
  /** Número da última versão publicada (0 se nunca publicado). */
  lastVersionNumber: number;
  archetype: string | null;
  hasOwnOpenaiKey: boolean;
  openaiApiKeyHint: string | null;
  hasAnthropicKey: boolean;
  /** Chave do provedor de voz cadastrada (só a dica dos 4 últimos volta). */
  hasVoiceKey: boolean;
  voiceApiKeyHint: string | null;
  anthropicApiKeyHint: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** Contador do rascunho: cada salvamento soma 1; quem salva manda o que carregou. */
  draftVersion: number;
};

/**
 * O rascunho mudou no servidor desde que a tela o carregou (outra aba ou
 * janela salvou antes). Sem isto, o último a salvar sobrescrevia calado —
 * uma alteração foi perdida assim antes de publicar.
 */
export class DraftConflictError extends Error {
  readonly code = "DRAFT_CONFLICT";
  constructor(readonly draftVersion: number) {
    super("O rascunho foi alterado em outra janela ou aba desde que você o carregou. Recarregue para ver a versão mais nova.");
  }
}

/** Versão atual do rascunho (0 quando a coluna ainda não existe). */
export async function currentDraftVersion(id: string): Promise<number> {
  try {
    const rows = await (prisma as any).$queryRawUnsafe(`SELECT "draftVersion" FROM "ai_agent_configs" WHERE id = $1`, id);
    return Number(rows?.[0]?.draftVersion ?? 0) || 0;
  } catch {
    return 0;
  }
}

function configsEqual(a: V2AgentConfig, b: V2AgentConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function mapV2AutonomyToPrisma(mode: V2AgentConfig["autonomyMode"]): "AUTONOMOUS" | "DRAFT" {
  return mode === "auto" ? "AUTONOMOUS" : "DRAFT";
}

export async function getV2Agent(id: string, organizationId: string): Promise<V2AgentDetail | null> {
  const row = await (prisma as any).aIAgentConfig.findFirst({
    where: { id, organizationId, engine: "simple" },
    include: {
      user: { select: { name: true } },
      _count: { select: { versions: true } },
    },
  });
  if (!row) {
    const anyRow = await (prisma as any).aIAgentConfig.findUnique({
      where: { id },
      select: { organizationId: true, engine: true, userId: true },
    });
    log.error({ id, org: organizationId, anyRow }, "[getV2Agent] not found (engine=simple)");
    return null;
  }
  try {
    const publishedConfig = normalizeV2Config(row.simpleConfig);
    const draftConfig = row.draftConfig ? normalizeV2Config(row.draftConfig) : undefined;
    const voiceKeyHint = await agentVoiceKeyHint(id, organizationId);
    const lastVersion = await (prisma as any).aIAgentConfigVersion.findFirst({
      where: { agentId: id },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true },
    });
    return {
      id: row.id,
      name: row.user?.name ?? "",
      active: row.active,
      publishedConfig,
      draftConfig,
      hasUnpublishedChanges: draftConfig ? !configsEqual(publishedConfig, draftConfig) : false,
      lastVersionNumber: lastVersion?.versionNumber ?? 0,
      archetype: row.archetype,
      hasOwnOpenaiKey: Boolean(row.openaiApiKeyEnc),
      openaiApiKeyHint: row.openaiApiKeyHint ?? null,
      hasAnthropicKey: Boolean(row.anthropicApiKeyEnc),
      anthropicApiKeyHint: row.anthropicApiKeyHint ?? null,
      hasVoiceKey: voiceKeyHint !== null,
      voiceApiKeyHint: voiceKeyHint,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      draftVersion: await currentDraftVersion(id),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ id, err }, "[ai-v2] invalid config for agent");
    throw new Error(`Configuração inválida para o agente ${id}: ${msg}`);
  }
}

export async function createV2Agent(organizationId: string, input: {
  name: string;
  preset?: string;
  config?: unknown;
  active?: boolean;
  openaiApiKey?: string | null;
}): Promise<{ id: string; config: V2AgentConfig }> {
  let config: V2AgentConfig;
  if (input.config) {
    const validated = validateV2Config(input.config);
    if (!validated.ok) throw new Error(formatZodIssues(validated.errors));
    config = validated.data;
  } else {
    const preset = listV2Presets().find((p) => p.key === input.preset)?.config ?? blankPreset();
    config = { ...preset, name: input.name || preset.name };
  }

  const safeSlug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "agente";
  let email = `${safeSlug}@ai.local`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const exists = await (prisma as any).user.findFirst({ where: { email } });
    if (!exists) break;
    email = `${safeSlug}-${Math.random().toString(36).slice(2, 6)}@ai.local`;
  }

  const systemPromptTemplate = config.tone
    ? `Tom: ${config.tone}\n${config.globalRules.join("\n")}`
    : "";

  return await (prisma as any).$transaction(async (tx: any) => {
    const user = await tx.user.create({
      data: {
        name: input.name,
        email,
        type: "AI",
        role: "MEMBER",
        hashedPassword: null,
        avatarUrl: null,
        organizationId,
        number: await nextUserNumber(organizationId, tx),
      },
    });

    const row = await tx.aIAgentConfig.create({
      data: {
        organizationId,
        userId: user.id,
        // Nasce desligado: quem liga é a primeira publicação. Ligado desde a
        // criação, respondia com o modelo inicial antes de ser publicado.
        active: input.active ?? false,
        engine: "simple",
        archetype: "ATENDIMENTO",
        model: config.model ?? "gpt-4o-mini",
        responseBehavior: config.responseBehavior ?? "balanced",
        temperature: 0.4,
        systemPromptTemplate,
        simpleConfig: config as unknown as Record<string, unknown>,
        draftConfig: config as unknown as Record<string, unknown>,
        autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
        dailyTokenCap: 0,
        enabledTools: [],
        ...(openaiKeyFields(input.openaiApiKey) ?? {}),
      },
    });
    return { id: row.id, config };
  });
}

/**
 * Ligar um agente cuja versão publicada não tem número escolhido: ele passa a
 * atender as conversas novas de qualquer número sem agente próprio. Só liga
 * com confirmação explícita.
 */
export class ActivationNeedsChannelError extends Error {
  readonly code = "ACTIVATION_NEEDS_CHANNEL";
  constructor() {
    super("A versão publicada não tem número de WhatsApp escolhido: ligado assim, o agente atende as conversas novas de qualquer número que não tenha outro agente. Escolha o número e publique, ou confirme que é isso mesmo.");
    this.name = "ActivationNeedsChannelError";
  }
}

/**
 * `PUT` do agente com `config`: a configuração publicada só muda por
 * rascunho → publicação, que cria versão, roda os validadores e grava a
 * trilha. Antes, o `PUT` gravava `simpleConfig` direto, sem nada disso.
 */
export class ConfigViaPutRefusedError extends Error {
  readonly code = "CONFIG_VIA_PUT_REFUSED";
  constructor() {
    super("A configuração do agente não é alterada por aqui. Salve o rascunho (PUT /api/ai-agents-v2/:id/draft) e publique (POST /api/ai-agents-v2/:id/publish).");
    this.name = "ConfigViaPutRefusedError";
  }
}

/**
 * Ligar um agente que nunca foi publicado: a configuração que passaria a
 * atender não tem versão nem passou pelos validadores (a criação grava o
 * modelo inicial direto). Ligar exige ao menos uma versão publicada.
 */
export class ActivationNeedsPublishedVersionError extends Error {
  readonly code = "ACTIVATION_NEEDS_VERSION";
  constructor() {
    super("Este agente ainda não foi publicado. Publique uma versão antes de ligar.");
    this.name = "ActivationNeedsPublishedVersionError";
  }
}

export async function updateV2Agent(
  id: string,
  organizationId: string,
  input: { name?: string; active?: boolean; config?: unknown; openaiApiKey?: string | null; anthropicApiKey?: string | null; voiceApiKey?: string | null; confirmAnyChannel?: boolean },
  userId?: string | null,
): Promise<{ id: string; config: V2AgentConfig }> {
  // Defesa em profundidade: a rota já recusa com 400 antes de chegar aqui.
  if (input.config !== undefined) throw new ConfigViaPutRefusedError();

  const agent = await (prisma as any).aIAgentConfig.findFirst({
    where: { id, organizationId, engine: "simple" },
    select: { userId: true, simpleConfig: true, active: true, openaiApiKeyEnc: true, anthropicApiKeyEnc: true, user: { select: { name: true } } },
  });
  if (!agent) throw new Error("Agente não encontrado.");

  // Só na passagem de desligado para ligado: quem já está ligado segue como está.
  if (input.active === true && agent.active === false) {
    const published = await (prisma as any).aIAgentConfigVersion.findFirst({
      where: { agentId: id, organizationId },
      select: { versionNumber: true },
    });
    if (!published) throw new ActivationNeedsPublishedVersionError();
  }
  if (input.active === true && agent.active === false && input.confirmAnyChannel !== true) {
    const effective = agent.simpleConfig as { channelIds?: unknown } | null;
    const channels = Array.isArray(effective?.channelIds) ? effective.channelIds.filter((c) => typeof c === "string" && c.length > 0) : [];
    if (channels.length === 0) throw new ActivationNeedsChannelError();
  }

  const data: Record<string, unknown> = {};
  if (input.active !== undefined) data.active = input.active;
  if (input.name !== undefined) {
    data.simpleConfig = { ...agent.simpleConfig, name: input.name };
  }
  const keyUpdate = openaiKeyFields(input.openaiApiKey);
  if (keyUpdate) {
    data.openaiApiKeyEnc = keyUpdate.openaiApiKeyEnc;
    data.openaiApiKeyHint = keyUpdate.openaiApiKeyHint;
  }
  const anthropicUpdate = anthropicKeyFields(input.anthropicApiKey);
  if (anthropicUpdate) {
    data.anthropicApiKeyEnc = anthropicUpdate.anthropicApiKeyEnc;
    data.anthropicApiKeyHint = anthropicUpdate.anthropicApiKeyHint;
  }

  // Chave do provedor de voz: validada antes de gravar qualquer coisa.
  const voiceUpdate = voiceKeyFields(input.voiceApiKey);

  // Trilha só do que mudou de fato (a tela reenvia nome e estado a cada
  // salvamento). Chave nunca entra: só o fato de ter sido trocada.
  const diff: AuditDiffEntry[] = [];
  const previousName = (agent.simpleConfig as { name?: unknown } | null)?.name ?? agent.user?.name ?? null;
  if (input.name !== undefined && input.name !== previousName) diff.push({ field: "name", before: previousName, after: input.name });
  if (input.active !== undefined && input.active !== agent.active) {
    diff.push({ field: "active", before: agent.active, after: input.active });
    if (input.active && input.confirmAnyChannel === true) diff.push({ field: "confirmAnyChannel", after: true });
  }
  if (keyUpdate && (keyUpdate.openaiApiKeyEnc || agent.openaiApiKeyEnc)) {
    diff.push({ field: "openaiApiKey", after: keyUpdate.openaiApiKeyEnc ? "trocada" : "removida" });
  }
  if (anthropicUpdate && (anthropicUpdate.anthropicApiKeyEnc || agent.anthropicApiKeyEnc)) {
    diff.push({ field: "anthropicApiKey", after: anthropicUpdate.anthropicApiKeyEnc ? "trocada" : "removida" });
  }
  if (voiceUpdate) diff.push({ field: "voiceApiKey", after: voiceUpdate.voiceApiKeyEnc ? "trocada" : "removida" });

  const row = await (prisma as any).$transaction(async (tx: any) => {
    if (input.name !== undefined && agent.userId) {
      await tx.user.update({ where: { id: agent.userId }, data: { name: input.name } });
    }
    const updated = await tx.aIAgentConfig.update({
      where: { id, organizationId },
      data,
    });
    // Chave de voz na mesma transação: a trilha nunca diz "trocada" sem a troca.
    if (voiceUpdate) await saveAgentVoiceKey(id, organizationId, voiceUpdate, tx);
    if (diff.length > 0) {
      await writeConfigAudit(tx, { organizationId, agentId: id, userId, event: AUDIT_EVENTS.put, diff });
    }
    return updated;
  });
  return {
    id: row.id,
    config: normalizeV2Config(row.simpleConfig),
  };
}

export async function saveV2AgentDraft(
  id: string,
  organizationId: string,
  input: { config?: unknown; expectedDraftVersion?: number },
): Promise<{ id: string; config: V2AgentConfig; draftVersion: number }> {
  let config: V2AgentConfig | undefined;
  if (input.config !== undefined) {
    const validated = validateV2Config(input.config);
    if (!validated.ok) throw new Error(formatZodIssues(validated.errors));
    config = validated.data;
  }

  const existing = await (prisma as any).aIAgentConfig.findFirst({
    where: { id, organizationId, engine: "simple" },
    select: { id: true, draftConfig: true, simpleConfig: true },
  });
  if (!existing) throw new Error("Agente não encontrado.");

  if (config) {
    // Grava só se o rascunho ainda é o que a tela carregou (compare-and-set
    // no contador): duas abas salvando não se sobrescrevem mais em silêncio.
    const expected = typeof input.expectedDraftVersion === "number" ? input.expectedDraftVersion : undefined;
    const changed: number = await (prisma as any).$executeRawUnsafe(
      `UPDATE "ai_agent_configs" SET "draftConfig" = $1::jsonb, "draftVersion" = "draftVersion" + 1, "updatedAt" = NOW()
        WHERE id = $2 AND "organizationId" = $3${expected !== undefined ? ` AND "draftVersion" = $4` : ""}`,
      JSON.stringify(config),
      id,
      organizationId,
      ...(expected !== undefined ? [expected] : []),
    );
    if (!changed) throw new DraftConflictError(await currentDraftVersion(id));
  }
  return {
    id: existing.id,
    config: config ?? normalizeV2Config(existing.draftConfig ?? existing.simpleConfig),
    draftVersion: await currentDraftVersion(id),
  };
}

/**
 * O que a publicação vai conferir: a configuração crua do rascunho (ou da
 * publicada, sem rascunho) e o contador do rascunho, lidos juntos. O
 * contador fixa a versão: se mudar até a gravação, a publicação é recusada.
 */
export async function loadV2AgentPublishSnapshot(
  id: string,
  organizationId: string,
): Promise<{ raw: unknown; draftVersion: number } | null> {
  // raw-sql-revisado: filtra a linha do agente por id e "organizationId" (parâmetros $1 e $2).
  const rows: Array<{ draftConfig: unknown; simpleConfig: unknown; draftVersion: number | null }> = await (prisma as any).$queryRawUnsafe(
    `SELECT "draftConfig", "simpleConfig", "draftVersion" FROM "ai_agent_configs"
      WHERE id = $1 AND "organizationId" = $2 AND engine = 'simple'`,
    id,
    organizationId,
  );
  const row = rows?.[0];
  if (!row) return null;
  return { raw: row.draftConfig ?? row.simpleConfig ?? null, draftVersion: Number(row.draftVersion ?? 0) || 0 };
}

/** O rascunho mudou entre a validação e a gravação: o que seria publicado não foi o validado. */
export class DraftChangedSinceValidationError extends Error {
  readonly code = "DRAFT_CHANGED";
  constructor(readonly draftVersion: number) {
    super("O rascunho mudou enquanto a publicação era conferida. Confira de novo e publique.");
    this.name = "DraftChangedSinceValidationError";
  }
}

/** A publicação pedia quebra de vidro e não há autorização vigente deste usuário para este agente. */
export class BreakGlassRequiredError extends Error {
  readonly code = "BREAK_GLASS_REQUIRED";
  constructor() {
    super("Publicar com problemas que bloqueiam exige quebra de vidro vigente: abra uma, com o motivo, e publique de novo dentro da validade.");
    this.name = "BreakGlassRequiredError";
  }
}

export type PublishOptions = {
  comment?: string;
  /**
   * `draftVersion` lido antes da validação. Com ele, a publicação só grava se
   * o rascunho ainda é o validado (a linha fica travada até o fim).
   */
  expectedDraftVersion?: number;
  /**
   * Publicação por quebra de vidro: consome, na mesma transação, a
   * autorização vigente do usuário para o agente e grava o uso na trilha.
   * `flexibleCodes` são os achados contornados.
   */
  breakGlass?: { flexibleCodes: string[] };
};

export async function publishV2AgentVersion(
  id: string,
  organizationId: string,
  userId: string | undefined,
  commentOrOptions?: string | PublishOptions,
): Promise<{ id: string; versionNumber: number; config: V2AgentConfig; breakGlassGrantId?: string }> {
  const opts: PublishOptions = typeof commentOrOptions === "string" ? { comment: commentOrOptions } : (commentOrOptions ?? {});
  const comment = opts.comment;

  return await (prisma as any).$transaction(async (tx: any) => {
    // Trava a linha do agente: publicações simultâneas viram fila, o número
    // da versão não colide e a autorização de quebra de vidro é usada uma vez.
    // raw-sql-revisado: trava a linha do agente filtrando por id e "organizationId" (parâmetros $1 e $2).
    const locked: Array<{ draftConfig: unknown; simpleConfig: unknown; draftVersion: number | null }> = await tx.$queryRawUnsafe(
      `SELECT "draftConfig", "simpleConfig", "draftVersion" FROM "ai_agent_configs"
        WHERE id = $1 AND "organizationId" = $2 AND engine = 'simple' FOR UPDATE`,
      id,
      organizationId,
    );
    const agent = locked?.[0];
    if (!agent) throw new Error("Agente não encontrado.");
    if (opts.expectedDraftVersion !== undefined) {
      const current = Number(agent.draftVersion ?? 0) || 0;
      if (current !== opts.expectedDraftVersion) throw new DraftChangedSinceValidationError(current);
    }

    const source = agent.draftConfig ?? agent.simpleConfig;
    if (!source) throw new Error("Nenhuma configuração para publicar.");
    const config = normalizeV2Config(source);

    let breakGlassGrantId: string | undefined;
    if (opts.breakGlass) {
      if (!userId) throw new BreakGlassRequiredError();
      const grant = await findActiveBreakGlass(tx, { organizationId, agentId: id, userId });
      if (!grant) throw new BreakGlassRequiredError();
      breakGlassGrantId = grant.id;
    }

    const lastVersion = await tx.aIAgentConfigVersion.findFirst({
      where: { agentId: id },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true },
    });
    const nextVersion = (lastVersion?.versionNumber ?? 0) + 1;

    await tx.aIAgentConfigVersion.create({
      data: {
        organizationId,
        agentId: id,
        versionNumber: nextVersion,
        config: config as unknown as Record<string, unknown>,
        comment: comment ?? null,
        createdById: userId ?? null,
      },
    });

    await tx.aIAgentConfig.update({
      where: { id, organizationId },
      data: {
        simpleConfig: config as unknown as Record<string, unknown>,
        autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
        // Publicar não liga nem desliga: ligar é decisão separada, na tela.
        // A primeira publicação ligava o agente sozinha — sem número
        // escolhido, ele assumia as conversas novas de todos os canais.
      },
    });

    if (breakGlassGrantId) {
      await writeConfigAudit(tx, {
        organizationId,
        agentId: id,
        userId,
        event: AUDIT_EVENTS.breakGlassUsed,
        diff: [
          { field: "grantId", after: breakGlassGrantId },
          { field: "versionNumber", after: nextVersion },
          { field: "flexibleCodes", after: opts.breakGlass?.flexibleCodes ?? [] },
        ],
      });
    }
    await writeConfigAudit(tx, {
      organizationId,
      agentId: id,
      userId,
      event: AUDIT_EVENTS.publish,
      diff: [
        { field: "versionNumber", before: lastVersion?.versionNumber ?? 0, after: nextVersion },
        { field: "draftVersion", after: Number(agent.draftVersion ?? 0) || 0 },
        ...(breakGlassGrantId ? [{ field: "breakGlassGrantId", after: breakGlassGrantId }] : []),
      ],
    });

    return { id, versionNumber: nextVersion, config, ...(breakGlassGrantId ? { breakGlassGrantId } : {}) };
  });
}

export async function listV2AgentVersions(
  id: string,
  organizationId: string,
): Promise<{ versionNumber: number; comment?: string | null; createdAt: Date; createdById?: string | null; createdByName?: string | null }[]> {
  const rows: Array<{ versionNumber: number; comment: string | null; createdAt: Date; createdById: string | null }> =
    await (prisma as any).aIAgentConfigVersion.findMany({
      where: { agentId: id, organizationId },
      orderBy: { versionNumber: "desc" },
      take: 50,
      select: { versionNumber: true, comment: true, createdAt: true, createdById: true },
    });
  const authorIds = [...new Set(rows.map((r) => r.createdById).filter((v): v is string => Boolean(v)))];
  const authors: Array<{ id: string; name: string | null }> = authorIds.length
    ? await (prisma as any).user.findMany({ where: { id: { in: authorIds }, organizationId }, select: { id: true, name: true } })
    : [];
  const nameOf = new Map(authors.map((a) => [a.id, a.name]));
  return rows.map((r) => ({ ...r, createdByName: r.createdById ? nameOf.get(r.createdById) ?? null : null }));
}

/**
 * Traz uma versão publicada de volta para o rascunho. Não publica: a pessoa
 * testa e publica de novo se quiser voltar a ela no WhatsApp.
 */
export async function restoreV2AgentVersionToDraft(
  id: string,
  organizationId: string,
  versionNumber: number,
  userId?: string | null,
): Promise<{ id: string; config: V2AgentConfig }> {
  const version = await (prisma as any).aIAgentConfigVersion.findFirst({
    where: { agentId: id, organizationId, versionNumber },
    select: { config: true },
  });
  if (!version) throw new Error("Versão não encontrada.");
  const result = await saveV2AgentDraft(id, organizationId, { config: version.config });
  // Restaurar só muda o rascunho; a publicação seguinte grava a própria linha.
  await writeConfigAuditSafe(prisma, {
    organizationId,
    agentId: id,
    userId,
    event: AUDIT_EVENTS.restore,
    diff: [
      { field: "restoredVersion", after: versionNumber },
      { field: "draftVersion", after: result.draftVersion },
    ],
  });
  return result;
}

export async function deleteV2Agent(id: string, organizationId: string): Promise<void> {
  await (prisma as unknown as {
    aIAgentConfig: {
      deleteMany: (args: { where: { id: string; organizationId: string; engine: string } }) => Promise<void>;
    };
  }).aIAgentConfig.deleteMany({
    where: { id, organizationId, engine: "simple" },
  });
}

export function listV2PresetsService(): Array<{ key: string; label: string; config: V2AgentConfig }> {
  return listV2Presets();
}
