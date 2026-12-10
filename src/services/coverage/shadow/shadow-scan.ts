/**
 * Cobertura de espera humana, PR 2: varredura em modo SOMBRA.
 *
 * Uma passada a mais no tick do worker de inatividade. Para as organizações
 * com `conversation.humanWaitCoverage` habilitada em modo `shadow`, acha as
 * conversas com dono pessoa (ou fila pós-transferência, se a regra incluir)
 * sem resposta HUMANA há X min, aplica a regra pura do PR 1
 * (`decideHumanWaitCoverage`) e GRAVA o episódio com a ação que teria sido
 * tomada (ou o grupo de controle).
 *
 * GARANTIA CENTRAL: esta passada NÃO envia nada. Não fala com o cliente, com a
 * pessoa dona nem com supervisor; não emite evento em tempo real nem push;
 * não marca conversa como respondida; não toca em mensagens. A única escrita é
 * na tabela `conversation_coverage_episodes` (ids, contadores, códigos e
 * horários; nenhum texto). Nenhum módulo de envio é importado (há teste que
 * confere os imports e outro que prova que nenhuma função de envio é chamada).
 *
 * Sem configuração = nada acontece: sem organização habilitada em sombra a
 * passada faz UMA leitura (as chaves de configuração) e sai.
 *
 * Episódio: 1 por conversa+âncora (índice único). Mensagem humana o encerra
 * (`human_replied`), assim como encerramento da conversa, troca de dono e
 * vencimento da janela de observação. O horário real da 1ª resposta humana
 * fica em `humanRepliedAt` (da própria mensagem, não do tick).
 *
 * Nenhum domínio de cliente.
 */

import { randomUUID } from "node:crypto";

import { isIdleClosingText } from "@/lib/ai-agents/tabulation-classify-policy";
import { getLogger } from "@/lib/logger";
import { PROACTIVE_SENDS_STOPPED_KEY, parseProactiveSendsStopped } from "@/lib/proactive-send-guard";
import { prismaBase } from "@/lib/prisma-base";
import { isOptOut } from "@/services/ai-v2/agenda";
import { isHumanAttendanceWindowOpen } from "@/services/ai/human-queue-policy";

import {
  HUMAN_WAIT_COVERAGE_SETTING_KEY,
  parseCoverageConfigOrDisabled,
  type HumanWaitCoverageConfig,
} from "../config";
import {
  decideHumanWaitCoverage,
  matchCoverageRule,
  type CoverageAction,
  type CoverageConversationState,
  type CoverageDecision,
  type CoverageLastOutboundOrigin,
  type CoverageOwnerKind,
  type CoveragePendingKind,
} from "../rules";
import {
  bumpEndedEpisodeSeen,
  countEpisodesTodayByConversation,
  countEpisodesTodayForOrg,
  defaultRawDb,
  episodesTableReady,
  insertEpisode,
  listDiscoveryCandidates,
  listEpisodesDueForReview,
  loadConversationStates,
  loadPendingInbound,
  updateOpenEpisode,
  type EpisodeFields,
  type OpenEpisodeRow,
  type PendingMessageRow,
  type RawDb,
  type StateRow,
} from "./shadow-sql";

const log = getLogger("coverage-shadow");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const SHADOW_DEFAULTS = {
  /** Candidatas novas por org por tick. */
  discoveryBatch: 200,
  /** Episódios abertos revisados por org por tick. */
  reviewBatch: 300,
  /** Janela de observação: âncora mais velha que isto encerra o episódio (`expired`). */
  lookbackHours: 24,
  /** Orçamento de tempo da passada inteira; o que sobrar fica para o próximo tick. */
  tickBudgetMs: 20_000,
} as const;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

export function shadowLimitsFromEnv() {
  return {
    discoveryBatch: envInt("AI_HUMAN_WAIT_COVERAGE_BATCH", SHADOW_DEFAULTS.discoveryBatch, 1, 1000),
    reviewBatch: envInt("AI_HUMAN_WAIT_COVERAGE_REVIEW_BATCH", SHADOW_DEFAULTS.reviewBatch, 1, 2000),
    lookbackHours: envInt("AI_HUMAN_WAIT_COVERAGE_LOOKBACK_HOURS", SHADOW_DEFAULTS.lookbackHours, 1, 72),
    tickBudgetMs: envInt("AI_HUMAN_WAIT_COVERAGE_TICK_BUDGET_MS", SHADOW_DEFAULTS.tickBudgetMs, 1000, 120_000),
  };
}

export type ShadowLimits = ReturnType<typeof shadowLimitsFromEnv>;

// ---------------------------------------------------------------------------
// Peças puras
// ---------------------------------------------------------------------------

/** Dono da conversa, a partir do que o banco devolveu. */
export function ownerKindOf(s: Pick<StateRow, "assigneeType" | "assignedToId" | "stateOwner">): CoverageOwnerKind {
  if (s.assigneeType === "HUMAN") return "person";
  if (s.assigneeType === "AI") return "ai";
  if (!s.assignedToId) return s.stateOwner === "pessoa" ? "queueAfterTransfer" : "unassigned";
  return "unknown";
}

export function priorOriginOf(s: Pick<StateRow, "priorAuthorType" | "priorHasAiAgent">): CoverageLastOutboundOrigin {
  if (!s.priorAuthorType) return "none";
  if (s.priorAuthorType === "human") return "human";
  if (s.priorAuthorType === "bot") return s.priorHasAiAgent ? "ai" : "automation";
  return "automation";
}

const AUDIO_TYPES = new Set(["audio", "ptt", "voice"]);
const MEANINGFUL_NON_TEXT_TYPES = new Set(["interactive", "button", "button_reply", "list_reply", "order", "location", "contacts"]);

export type PendingSummary = { kind: CoveragePendingKind; optedOut: boolean; count: number };

/**
 * Reduz as mensagens pendentes do cliente a rótulos. O texto é lido só aqui,
 * em memória, e descartado: o retorno não carrega nenhum conteúdo.
 */
export function summarizePending(rows: PendingMessageRow[], isGroup: boolean): PendingSummary {
  if (isGroup) return { kind: "group", optedOut: false, count: rows.length };
  let meaningful = false;
  let audio = false;
  let optedOut = false;
  for (const m of rows) {
    const type = (m.messageType || "text").toLowerCase();
    if (AUDIO_TYPES.has(type)) {
      audio = true;
      continue;
    }
    const text = typeof m.content === "string" ? m.content.trim() : "";
    if (text) {
      if (isOptOut(text, undefined)) optedOut = true;
      if (!isIdleClosingText(text)) meaningful = true;
    } else if (MEANINGFUL_NON_TEXT_TYPES.has(type)) {
      meaningful = true;
    }
  }
  const hasAnyText = rows.some((m) => typeof m.content === "string" && m.content.trim() !== "" && !AUDIO_TYPES.has((m.messageType || "").toLowerCase()));
  let kind: CoveragePendingKind;
  if (meaningful) kind = "text";
  else if (hasAnyText) kind = "courtesy";
  else if (audio) kind = "audio_without_transcript";
  else kind = "media_without_text";
  return { kind, optedOut, count: rows.length };
}

const actionKinds = (list: Array<{ kind: CoverageAction }>): CoverageAction[] => list.map((a) => a.kind);
const uniq = (xs: string[]) => [...new Set(xs)];

/** Dono mudou para fora do escopo da regra, conversa fechada ou resposta humana: o episódio acaba. */
export type EndReason = "human_replied" | "conversation_closed" | "owner_changed" | "expired";

type ExistingForDecision = Pick<OpenEpisodeRow, "outcome" | "plannedActions"> | null;

/** Próxima revisão: perto do vencimento a cada 60 s; depois, espaçada. */
export function nextReviewFor(
  outcome: EpisodeFields["outcome"],
  now: Date,
  dueAt: Date | null,
  retryAt: Date | null,
): Date {
  let delay = 5 * MINUTE_MS;
  if (outcome !== "blocked") {
    const sinceDue = dueAt ? now.getTime() - dueAt.getTime() : 0;
    delay = sinceDue < 35 * MINUTE_MS ? MINUTE_MS : 10 * MINUTE_MS;
  }
  let at = now.getTime() + delay;
  if (retryAt) at = Math.min(at, Math.max(retryAt.getTime(), now.getTime() + 30_000));
  return new Date(at);
}

export type EvaluateInput = {
  config: HumanWaitCoverageConfig;
  now: Date;
  state: StateRow;
  anchorMessageId: string;
  anchorAt: Date;
  pending: PendingSummary;
  businessOpen: boolean | null;
  proactiveSendsStopped: boolean;
  episodesTodayForConversation: number;
  episodesTodayForOrg: number;
  existing: ExistingForDecision;
};

/**
 * Aplica a regra pura e devolve o que gravar. Não toca em banco nem em envio.
 * Para episódio já `would_act`/`control`, só novas ações (ex.: supervisor em
 * X2) mudam o resultado; bloqueio posterior (opt-out, expediente) não desfaz
 * o que a sombra já registrou. Troca de dono encerra (`owner_changed`).
 */
export function evaluateEpisode(
  i: EvaluateInput,
): { fields: EpisodeFields; end: EndReason | null; keep: boolean } {
  const { state: s, now } = i;
  const ownerKind = ownerKindOf(s);
  const lastInboundAt = s.lastInboundAt ?? i.anchorAt;
  const cs: CoverageConversationState = {
    conversationId: s.conversationId,
    status: s.status,
    departmentId: s.departmentId,
    channelId: s.channelId,
    channelType: s.channelType,
    ownerKind,
    isReturnToHumanTicket: false,
    lastMessageDirection: null,
    anchorAt: i.anchorAt,
    lastInboundAt,
    humanRepliedAfterAnchor: false,
    lastOutboundOrigin: priorOriginOf(s),
    nonHumanOutboundAfterAnchor: s.nonHumanOutAfterAnchor,
    pendingKind: i.pending.kind,
    customerOptedOut: i.pending.optedOut,
    automationWaitActive: s.automationWait,
    businessOpen: i.businessOpen,
    episodesTodayForConversation: i.episodesTodayForConversation,
    episodesTodayForOrg: i.episodesTodayForOrg,
    proactiveSendsStopped: i.proactiveSendsStopped,
    existingEpisode:
      i.existing && i.existing.outcome !== "blocked"
        ? { actionsDone: i.existing.plannedActions as CoverageAction[] }
        : null,
  };
  const decision: CoverageDecision = decideHumanWaitCoverage(i.config, cs, now);
  const rule = matchCoverageRule(i.config, { departmentId: s.departmentId, channelId: s.channelId })?.rule ?? null;
  const dueAt = rule ? new Date(i.anchorAt.getTime() + rule.waitMinutes * MINUTE_MS) : null;
  const wasActed = !!i.existing && i.existing.outcome !== "blocked";

  const base = {
    departmentId: s.departmentId,
    channelId: s.channelId,
    ownerKind,
    mode: i.config.mode,
    pendingInboundCount: i.pending.count,
    lastInboundSeenAt: lastInboundAt,
    humanRepliedAt: null,
    endedAt: null,
    endReason: null,
  } as const;

  if (decision.kind === "not_eligible") {
    if (wasActed) {
      // Já agiria: bloqueio posterior (opt-out, expediente...) não desfaz o registro;
      // só o dono fora do escopo encerra. `keep` = o chamador preserva o que já foi gravado.
      const keepFields = {
        ...base,
        nextReviewAt: nextReviewFor(i.existing!.outcome as "would_act" | "control", now, dueAt, decision.retryAt),
      } as EpisodeFields;
      return { fields: keepFields, end: decision.reason === "owner_not_allowed" ? "owner_changed" : null, keep: true };
    }
    const f: EpisodeFields = {
      ...base,
      ruleId: decision.ruleId,
      configRevision: i.config.revision,
      arm: "none",
      holdoutBucket: null,
      outcome: "blocked",
      blockReason: decision.reason,
      plannedActions: [],
      droppedActions: [],
      priorOutboundOrigin: priorOriginOf(s),
      waitMinutes: rule?.waitMinutes ?? null,
      dueAt,
      firstActAt: null,
      nextReviewAt: nextReviewFor("blocked", now, dueAt, decision.retryAt),
    };
    return { fields: f, end: null, keep: false };
  }

  const eligible = decision.kind === "eligible";
  const newKinds = eligible ? actionKinds(decision.actions) : actionKinds(decision.wouldHaveActions);
  const planned = uniq([...(i.existing?.plannedActions ?? []), ...newKinds]);
  const dropped = eligible ? decision.droppedActions.map((d) => `${d.action}:${d.reason}`) : [];
  const f: EpisodeFields = {
    ...base,
    ruleId: decision.ruleId,
    configRevision: decision.configRevision,
    arm: eligible ? "treatment" : "control",
    holdoutBucket: eligible ? null : decision.bucket,
    outcome: eligible ? "would_act" : "control",
    blockReason: null,
    plannedActions: planned,
    droppedActions: dropped,
    priorOutboundOrigin: decision.priorOutboundOrigin,
    waitMinutes: rule?.waitMinutes ?? null,
    dueAt,
    firstActAt: now,
    nextReviewAt: nextReviewFor(eligible ? "would_act" : "control", now, dueAt, eligible ? decision.supervisorAlertAt : null),
  };
  return { fields: f, end: null, keep: false };
}

/** Campos como estão gravados num episódio aberto. */
export function fieldsOfEpisode(ep: OpenEpisodeRow): EpisodeFields {
  return {
    departmentId: ep.departmentId,
    channelId: ep.channelId,
    ownerKind: ep.ownerKind,
    ruleId: ep.ruleId,
    configRevision: ep.configRevision,
    mode: ep.mode,
    arm: ep.arm as EpisodeFields["arm"],
    holdoutBucket: ep.holdoutBucket,
    outcome: ep.outcome as EpisodeFields["outcome"],
    blockReason: ep.blockReason,
    plannedActions: ep.plannedActions,
    droppedActions: ep.droppedActions,
    priorOutboundOrigin: ep.priorOutboundOrigin,
    pendingInboundCount: ep.pendingInboundCount,
    waitMinutes: ep.waitMinutes,
    dueAt: ep.dueAt,
    lastInboundSeenAt: ep.lastInboundSeenAt,
    firstActAt: ep.firstActAt,
    humanRepliedAt: null,
    endedAt: null,
    endReason: null,
    nextReviewAt: null,
  };
}

// ---------------------------------------------------------------------------
// Varredura
// ---------------------------------------------------------------------------

export type ShadowScanStats = {
  orgsEnabled: number;
  orgsScanned: number;
  discovered: number;
  reviewed: number;
  recorded: number;
  ended: number;
  skippedNoAnchor: number;
  budgetExceeded: boolean;
  tookMs: number;
};

const emptyStats = (): ShadowScanStats => ({
  orgsEnabled: 0, orgsScanned: 0, discovered: 0, reviewed: 0, recorded: 0, ended: 0,
  skippedNoAnchor: 0, budgetExceeded: false, tookMs: 0,
});

export type ShadowScanDeps = {
  db?: RawDb;
  /** Leitura das chaves de configuração (uma consulta cross-tenant). */
  readSettings?: () => Promise<Array<{ organizationId: string; value: string }>>;
  readKillSwitches?: (orgIds: string[]) => Promise<Map<string, boolean>>;
  businessOpen?: (now: Date) => boolean | null;
  limits?: Partial<ShadowLimits>;
  clock?: () => number;
};

type ShadowOrg = { organizationId: string; config: HumanWaitCoverageConfig };

const warnedBadConfig = new Map<string, number>();

async function defaultReadSettings(): Promise<Array<{ organizationId: string; value: string }>> {
  return prismaBase.organizationSetting.findMany({
    where: { key: HUMAN_WAIT_COVERAGE_SETTING_KEY },
    select: { organizationId: true, value: true },
  });
}

async function defaultReadKillSwitches(orgIds: string[]): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  try {
    const rows = await prismaBase.organizationSetting.findMany({
      where: { key: PROACTIVE_SENDS_STOPPED_KEY, organizationId: { in: orgIds } },
      select: { organizationId: true, value: true },
    });
    for (const id of orgIds) out.set(id, false);
    for (const r of rows) out.set(r.organizationId, parseProactiveSendsStopped(r.value));
  } catch {
    // Falha fechada (igual à guarda de envio): ilegível = acionado.
    for (const id of orgIds) out.set(id, true);
  }
  return out;
}

function defaultBusinessOpen(now: Date): boolean | null {
  try {
    return isHumanAttendanceWindowOpen(now);
  } catch {
    return null;
  }
}

/** Orgs com a capacidade ligada em sombra. Valor ilegível/inválido = desligada (falha fechada). */
export function pickShadowOrgs(rows: Array<{ organizationId: string; value: string }>, nowMs = Date.now()): ShadowOrg[] {
  const out: ShadowOrg[] = [];
  for (const r of rows) {
    let raw: unknown;
    try {
      raw = JSON.parse(r.value);
    } catch {
      raw = null;
    }
    const { config, errors } = parseCoverageConfigOrDisabled(raw);
    if (errors.length > 0 && raw !== null && raw !== "") {
      const last = warnedBadConfig.get(r.organizationId) ?? 0;
      if (nowMs - last > HOUR_MS) {
        warnedBadConfig.set(r.organizationId, nowMs);
        log.warn({ org: r.organizationId, errors: errors.slice(0, 5) }, "[coverage-shadow] configuração inválida: cobertura desligada para a org");
      }
    }
    if (config.enabled && config.mode === "shadow" && config.rules.length > 0) {
      out.push({ organizationId: r.organizationId, config });
    }
  }
  return out;
}

let tableOk: { at: number; ok: boolean } | null = null;
let rotation = 0;

export function resetShadowScanCachesForTest(): void {
  tableOk = null;
  rotation = 0;
  warnedBadConfig.clear();
}

export async function processHumanWaitCoverage(
  now: Date = new Date(),
  deps: ShadowScanDeps = {},
): Promise<ShadowScanStats> {
  const clock = deps.clock ?? Date.now;
  const t0 = clock();
  const stats = emptyStats();
  const limits: ShadowLimits = { ...shadowLimitsFromEnv(), ...deps.limits };
  const db = deps.db ?? defaultRawDb();

  const settings = await (deps.readSettings ?? defaultReadSettings)();
  const orgs = pickShadowOrgs(settings, now.getTime());
  stats.orgsEnabled = orgs.length;
  if (orgs.length === 0) {
    stats.tookMs = clock() - t0;
    return stats;
  }

  // Código no ar antes da migração: a passada fica parada (conferido a cada 5 min).
  if (!tableOk || now.getTime() - tableOk.at > 5 * MINUTE_MS) {
    tableOk = { at: now.getTime(), ok: await episodesTableReady(db) };
  }
  if (!tableOk.ok) {
    log.warn("[coverage-shadow] tabela conversation_coverage_episodes ausente: passada parada");
    stats.tookMs = clock() - t0;
    return stats;
  }

  const kill = await (deps.readKillSwitches ?? defaultReadKillSwitches)(orgs.map((o) => o.organizationId));
  const businessOpen = (deps.businessOpen ?? defaultBusinessOpen)(now);

  // Rodízio: sem orçamento para todas, a próxima passada começa em outra org.
  const start = rotation++ % orgs.length;
  for (let k = 0; k < orgs.length; k++) {
    if (clock() - t0 > limits.tickBudgetMs) {
      stats.budgetExceeded = true;
      break;
    }
    const org = orgs[(start + k) % orgs.length]!;
    try {
      await scanOrg(db, now, org, limits, businessOpen, kill.get(org.organizationId) ?? true, stats);
      stats.orgsScanned++;
    } catch (err) {
      // Uma org com problema não derruba as outras.
      log.warn(
        { org: org.organizationId, err: err instanceof Error ? err.message : String(err) },
        "[coverage-shadow] falha ao varrer a org",
      );
    }
  }
  stats.tookMs = clock() - t0;
  if (stats.discovered + stats.reviewed + stats.recorded + stats.ended > 0 || stats.budgetExceeded) {
    log.info({ ...stats }, "[coverage-shadow] passada concluída");
  }
  return stats;
}

type Work = {
  conversationId: string;
  episode: OpenEpisodeRow | null;
};

async function scanOrg(
  db: RawDb,
  now: Date,
  org: ShadowOrg,
  limits: ShadowLimits,
  businessOpen: boolean | null,
  killSwitch: boolean,
  stats: ShadowScanStats,
): Promise<void> {
  const { config, organizationId } = org;
  const rules = config.rules;
  const anyAll = (pick: "departmentIds" | "channelIds") => rules.some((r) => r[pick].length === 0);
  const union = (pick: "departmentIds" | "channelIds") => (anyAll(pick) ? null : uniq(rules.flatMap((r) => r[pick])));

  const reviewing = await listEpisodesDueForReview(db, now, organizationId, limits.reviewBatch);
  const discovered = await listDiscoveryCandidates(db, now, {
    organizationId,
    minWaitMinutes: Math.min(...rules.map((r) => r.waitMinutes)),
    lookbackHours: limits.lookbackHours,
    person: rules.some((r) => r.owners.includes("person")),
    queueAfterTransfer: rules.some((r) => r.owners.includes("queueAfterTransfer")),
    departmentIds: union("departmentIds"),
    channelIds: union("channelIds"),
    limit: limits.discoveryBatch,
  });
  stats.reviewed += reviewing.length;
  stats.discovered += discovered.length;

  const work: Work[] = [
    ...reviewing.map((e) => ({ conversationId: e.conversationId, episode: e })),
    ...discovered.map((id) => ({ conversationId: id, episode: null })),
  ];
  if (work.length === 0) return;

  const states = await loadConversationStates(
    db,
    now,
    work.map((w) => w.conversationId),
    work.map((w) => w.episode?.anchorAt ?? null),
  );
  const byConv = new Map(states.map((s) => [s.conversationId, s]));

  // Âncora efetiva de cada item: a do episódio aberto; senão, a recém-calculada.
  const items = work.flatMap((w) => {
    const s = byConv.get(w.conversationId);
    if (!s) return [];
    const anchorAt = w.episode?.anchorAt ?? s.anchorAt;
    const anchorMessageId = w.episode?.anchorMessageId ?? s.anchorMessageId;
    return [{ w, s, anchorAt, anchorMessageId }];
  });

  const withAnchor = items.filter((x): x is typeof x & { anchorAt: Date; anchorMessageId: string } => {
    if (x.anchorAt && x.anchorMessageId) return true;
    stats.skippedNoAnchor++;
    return false;
  });

  const lookbackMs = limits.lookbackHours * HOUR_MS;
  const live = withAnchor.filter((x) => !x.w.episode || x.s.status === "OPEN");
  const needDecision = live.filter(
    (x) => !(x.w.episode && x.s.humanOutAfterEpisodeAnchorAt) && now.getTime() - x.anchorAt.getTime() <= lookbackMs,
  );

  const pendingRows = await loadPendingInbound(
    db,
    needDecision.map((x) => x.w.conversationId),
    needDecision.map((x) => x.anchorAt),
  );
  const pendingBy = new Map<string, PendingMessageRow[]>();
  for (const r of pendingRows) {
    const list = pendingBy.get(r.conversationId) ?? [];
    list.push(r);
    pendingBy.set(r.conversationId, list);
  }

  const todayByConv = await countEpisodesTodayByConversation(
    db,
    now,
    needDecision.map((x) => x.w.conversationId),
    needDecision.flatMap((x) => (x.w.episode ? [x.w.episode.id] : [])),
  );
  let orgToday = await countEpisodesTodayForOrg(db, now, organizationId);

  for (const x of withAnchor) {
    const { w, s, anchorAt, anchorMessageId } = x;
    const ep = w.episode;

    // ---- Encerramentos (só episódio aberto) ----
    if (ep) {
      const end = endReasonFor(s, ep, anchorAt, now, lookbackMs);
      if (end) {
        const humanAt = end === "human_replied" ? s.humanOutAfterEpisodeAnchorAt : null;
        await finishEpisode(db, now, ep, end, humanAt, stats);
        continue;
      }
    } else {
      // Descoberta: âncora velha demais ou episódio já encerrado para esta âncora.
      if (now.getTime() - anchorAt.getTime() > lookbackMs) {
        const f = endedStub(s, config, now, "expired", "anchor_expired");
        if (await insertEpisode(db, now, keyOf(organizationId, w.conversationId, anchorMessageId, anchorAt), f)) stats.recorded++;
        else await bumpEndedEpisodeSeen(db, w.conversationId, anchorMessageId, f.lastInboundSeenAt);
        continue;
      }
    }

    const pend = summarizePending(pendingBy.get(w.conversationId) ?? [], (s.waJid ?? "").endsWith("@g.us"));
    const { fields, end, keep } = evaluateEpisode({
      config,
      now,
      state: s,
      anchorMessageId,
      anchorAt,
      pending: pend,
      businessOpen,
      proactiveSendsStopped: killSwitch,
      episodesTodayForConversation: todayByConv.get(w.conversationId) ?? 0,
      episodesTodayForOrg: orgToday,
      existing: ep ? { outcome: ep.outcome, plannedActions: ep.plannedActions } : null,
    });

    if (ep) {
      const stored = fieldsOfEpisode(ep);
      const merged: EpisodeFields = keep
        ? {
            ...stored,
            departmentId: fields.departmentId,
            channelId: fields.channelId,
            ownerKind: fields.ownerKind,
            pendingInboundCount: fields.pendingInboundCount,
            lastInboundSeenAt: fields.lastInboundSeenAt,
            nextReviewAt: fields.nextReviewAt,
          }
        : { ...fields, firstActAt: ep.firstActAt ?? fields.firstActAt };
      const promoted = !keep && fields.outcome !== "blocked" && !ep.firstActAt;
      if (end) {
        await updateOpenEpisode(db, now, ep.id, { ...merged, endedAt: now, endReason: end, nextReviewAt: null });
        stats.ended++;
      } else {
        await updateOpenEpisode(db, now, ep.id, merged);
      }
      if (promoted) orgToday++;
    } else {
      const inserted = await insertEpisode(db, now, keyOf(organizationId, w.conversationId, anchorMessageId, anchorAt), fields);
      if (inserted) {
        stats.recorded++;
        if (fields.outcome !== "blocked") orgToday++;
      } else {
        // Já havia linha para esta âncora (corrida ou episódio encerrado): só avança o "visto".
        await bumpEndedEpisodeSeen(db, w.conversationId, anchorMessageId, fields.lastInboundSeenAt);
      }
    }
  }

  // Conversas sem âncora ou fora do escopo da revisão não geram linha; o contador já as soma.
}

const keyOf = (organizationId: string, conversationId: string, anchorMessageId: string, anchorAt: Date) => ({
  id: randomUUID(),
  organizationId,
  conversationId,
  anchorMessageId,
  anchorAt,
});

function endReasonFor(
  s: StateRow,
  ep: OpenEpisodeRow,
  anchorAt: Date,
  now: Date,
  lookbackMs: number,
): EndReason | null {
  if (s.status !== "OPEN") return "conversation_closed";
  if (s.humanOutAfterEpisodeAnchorAt) return "human_replied";
  if (now.getTime() - anchorAt.getTime() > lookbackMs) return "expired";
  void ep;
  return null;
}

function endedStub(
  s: StateRow,
  config: HumanWaitCoverageConfig,
  now: Date,
  end: EndReason,
  blockReason: string,
): EpisodeFields {
  return {
    departmentId: s.departmentId,
    channelId: s.channelId,
    ownerKind: ownerKindOf(s),
    ruleId: null,
    configRevision: config.revision,
    mode: config.mode,
    arm: "none",
    holdoutBucket: null,
    outcome: "blocked",
    blockReason,
    plannedActions: [],
    droppedActions: [],
    priorOutboundOrigin: priorOriginOf(s),
    pendingInboundCount: 0,
    waitMinutes: null,
    dueAt: null,
    lastInboundSeenAt: s.lastInboundAt ?? now,
    firstActAt: null,
    humanRepliedAt: null,
    endedAt: now,
    endReason: end,
    nextReviewAt: null,
  };
}

async function finishEpisode(
  db: RawDb,
  now: Date,
  ep: OpenEpisodeRow,
  end: EndReason,
  humanAt: Date | null,
  stats: ShadowScanStats,
): Promise<void> {
  // Mantém o que já foi decidido; só carimba o fim.
  await updateOpenEpisode(db, now, ep.id, {
    ...fieldsOfEpisode(ep),
    humanRepliedAt: humanAt,
    endedAt: now,
    endReason: end,
    nextReviewAt: null,
  });
  stats.ended++;
}
