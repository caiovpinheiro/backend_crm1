/**
 * Dados extras do card do Kanban (desenho D4), calculados para os cards JÁ
 * paginados do board e do "Carregar mais" — nunca para a etapa inteira.
 *
 *   - `stageEnteredAt`: quando o negócio entrou na etapa atual. Não há coluna
 *     gravada; sai do histórico `deal_events` (ver `buildStageEnteredAtSql`).
 *   - `nextActivity`: a tarefa pendente mais próxima (vem do include do card).
 *   - `automationRun`: automação RUNNING/PAUSED do contato do card.
 *
 * Duas consultas por carga (uma por assunto), com `= ANY(ids)` — sem N+1.
 * Falha numa delas não derruba o board: o campo sai `null` e fica no log.
 */
import { Prisma } from "@prisma/client";

import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { queryRawForOrg } from "@/lib/raw-sql/org-scoped";

const log = getLogger("board-card-extras");

// ---------------------------------------------------------------------------
// Próxima tarefa
// ---------------------------------------------------------------------------

export type BoardNextActivity = {
  id: string;
  type: string;
  title: string;
  /** `Activity.scheduledAt` (null = tarefa sem data). */
  dueAt: Date | null;
  /** `dueAt` já passou. */
  overdue: boolean;
};

type PendingActivity = {
  id: string;
  type: string;
  title: string;
  scheduledAt: Date | null;
  createdAt: Date;
};

/**
 * A primeira tarefa não concluída: a de data mais próxima (atrasadas
 * primeiro); sem data, a criada antes. `activities` vem do include do card
 * já nessa ordem, mas a escolha não depende disso.
 */
export function pickNextActivity(
  activities: readonly PendingActivity[] | null | undefined,
  now: Date,
): BoardNextActivity | null {
  if (!activities || activities.length === 0) return null;
  const time = (d: Date | null) => (d ? new Date(d).getTime() : null);
  const next = [...activities].sort((a, b) => {
    const sa = time(a.scheduledAt);
    const sb = time(b.scheduledAt);
    if (sa != null && sb != null && sa !== sb) return sa - sb;
    if (sa != null && sb == null) return -1;
    if (sa == null && sb != null) return 1;
    const ca = new Date(a.createdAt).getTime();
    const cb = new Date(b.createdAt).getTime();
    if (ca !== cb) return ca - cb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  })[0]!;
  const dueAt = next.scheduledAt ? new Date(next.scheduledAt) : null;
  return {
    id: next.id,
    type: next.type,
    title: next.title,
    dueAt,
    overdue: dueAt != null && dueAt.getTime() < now.getTime(),
  };
}

// ---------------------------------------------------------------------------
// Entrada na etapa atual
// ---------------------------------------------------------------------------

/**
 * Data de entrada na etapa atual, pelo ÚLTIMO evento de etapa do negócio
 * (`STAGE_CHANGED` → `meta.to.id`; `CREATED` → `meta.stageId`):
 *
 *   - o último evento leva à etapa atual → `STAGE_CHANGED`: a data dele;
 *     `CREATED`: a criação do negócio;
 *   - `CREATED` sem etapa gravada, ou nenhum evento de etapa → criação do
 *     negócio (nasceu ali e nunca teve movimentação registrada);
 *   - o último evento leva a OUTRA etapa → `null`: o negócio mudou de etapa
 *     por um caminho que não grava histórico (ex.: move do agente de IA v2
 *     por `updateDeal`). Melhor sem número do que um número errado.
 *
 * Índice `deal_events("dealId", "createdAt")`: um passo para trás por card.
 */
export function buildStageEnteredAtSql(args: {
  orgId: string;
  dealIds: readonly string[];
}): Prisma.Sql {
  return Prisma.sql`
    SELECT
      d.id,
      CASE
        WHEN ev.type IS NULL THEN d."createdAt"
        WHEN ev.type = 'CREATED' AND (ev.to_id IS NULL OR ev.to_id = d."stageId") THEN d."createdAt"
        WHEN ev.type = 'STAGE_CHANGED' AND ev.to_id = d."stageId" THEN ev.at
        ELSE NULL
      END AS entered_at
    FROM deals d
    LEFT JOIN LATERAL (
      SELECT
        e.type,
        e."createdAt" AS at,
        COALESCE(e.meta->'to'->>'id', e.meta->>'stageId') AS to_id
      FROM deal_events e
      WHERE e."dealId" = d.id
        AND e."organizationId" = ${args.orgId}
        AND e.type IN ('STAGE_CHANGED', 'CREATED')
      ORDER BY e."createdAt" DESC, (e.type = 'STAGE_CHANGED') DESC, e.id DESC
      LIMIT 1
    ) ev ON TRUE
    WHERE d."organizationId" = ${args.orgId}
      AND d.id = ANY(${[...args.dealIds]})
  `;
}

/** `dealId → stageEnteredAt` (null = não dá para saber pelo histórico). */
export async function loadStageEnteredAtByDeal(
  orgId: string,
  dealIds: readonly string[],
): Promise<Map<string, Date | null>> {
  const out = new Map<string, Date | null>();
  if (dealIds.length === 0) return out;
  // raw-sql-revisado: só ids e datas de deals/deal_events; org no WHERE das duas tabelas.
  const rows = await queryRawForOrg<{ id: string; entered_at: Date | string | null }[]>(
    prisma,
    orgId,
    buildStageEnteredAtSql({ orgId, dealIds }),
  );
  for (const r of rows) out.set(r.id, r.entered_at == null ? null : new Date(r.entered_at));
  return out;
}

// ---------------------------------------------------------------------------
// Automação em andamento
// ---------------------------------------------------------------------------

export type BoardAutomationRun = {
  automationId: string;
  automationName: string;
  /** Posição (1…stepCount) do passo atual na lista de passos; null = sem passo. */
  stepIndex: number | null;
  stepCount: number;
  status: "RUNNING" | "PAUSED";
};

type AutomationRunRow = {
  contactId: string;
  automationId: string;
  automation_name: string;
  status: string;
  pinned_deal_id: string | null;
  step_index: number | bigint | null;
  step_count: number | bigint | null;
};

/**
 * Uma linha por contato: o contexto RUNNING/PAUSED mexido por último
 * (`automation_contexts("contactId", status)`). Passo = posição do passo atual
 * na ordem `position, id` dos passos da automação (o fluxo é um grafo; a
 * posição na lista é a mesma do editor).
 */
export function buildAutomationRunSql(args: {
  orgId: string;
  contactIds: readonly string[];
}): Prisma.Sql {
  return Prisma.sql`
    SELECT DISTINCT ON (ac."contactId")
      ac."contactId",
      ac."automationId",
      a.name AS automation_name,
      ac.status::text AS status,
      NULLIF(ac.variables->>'dealId', '') AS pinned_deal_id,
      CASE WHEN cur.id IS NULL THEN NULL ELSE (
        SELECT COUNT(*)::int + 1
        FROM automation_steps s
        WHERE s."automationId" = ac."automationId"
          AND s."organizationId" = ${args.orgId}
          AND (s.position, s.id) < (cur.position, cur.id)
      ) END AS step_index,
      (
        SELECT COUNT(*)::int
        FROM automation_steps s
        WHERE s."automationId" = ac."automationId"
          AND s."organizationId" = ${args.orgId}
      ) AS step_count
    FROM automation_contexts ac
    INNER JOIN automations a
      ON a.id = ac."automationId" AND a."organizationId" = ${args.orgId}
    LEFT JOIN automation_steps cur
      ON cur.id = ac."currentStepId" AND cur."automationId" = ac."automationId"
    WHERE ac."organizationId" = ${args.orgId}
      AND ac."contactId" = ANY(${[...args.contactIds]})
      AND ac.status IN ('RUNNING', 'PAUSED')
    ORDER BY ac."contactId", ac."updatedAt" DESC, ac.id DESC
  `;
}

export type AutomationRunsByContact = Map<
  string,
  { run: BoardAutomationRun; pinnedDealId: string | null }
>;

export async function loadAutomationRunsByContact(
  orgId: string,
  contactIds: readonly string[],
): Promise<AutomationRunsByContact> {
  const out: AutomationRunsByContact = new Map();
  if (contactIds.length === 0) return out;
  // raw-sql-revisado: só ids, nome da automação, status e contagem de passos; org no WHERE/JOIN de todas as tabelas.
  const rows = await queryRawForOrg<AutomationRunRow[]>(
    prisma,
    orgId,
    buildAutomationRunSql({ orgId, contactIds }),
  );
  for (const r of rows) {
    if (out.has(r.contactId)) continue;
    out.set(r.contactId, {
      pinnedDealId: r.pinned_deal_id,
      run: {
        automationId: r.automationId,
        automationName: r.automation_name,
        stepIndex: r.step_index == null ? null : Number(r.step_index),
        stepCount: Number(r.step_count ?? 0),
        status: r.status === "PAUSED" ? "PAUSED" : "RUNNING",
      },
    });
  }
  return out;
}

/**
 * O contexto de automação é do CONTATO. Vale para todos os cards dele, salvo
 * quando o contexto fixou um negócio (`variables.dealId`): aí só para esse.
 */
export function automationRunForDeal(
  runs: AutomationRunsByContact,
  deal: { id: string; contactId: string | null },
): BoardAutomationRun | null {
  if (!deal.contactId) return null;
  const hit = runs.get(deal.contactId);
  if (!hit) return null;
  if (hit.pinnedDealId && hit.pinnedDealId !== deal.id) return null;
  return hit.run;
}

// ---------------------------------------------------------------------------
// Carga combinada (board e "Carregar mais")
// ---------------------------------------------------------------------------

export type BoardCardExtras = {
  stageEnteredAt: (dealId: string) => Date | null;
  automationRun: (deal: { id: string; contactId: string | null }) => BoardAutomationRun | null;
};

/**
 * Dispara as duas consultas juntas. Cada uma é independente e best-effort:
 * erro vira log + campo `null`, o board continua.
 */
export async function loadBoardCardExtras(
  orgId: string,
  dealIds: readonly string[],
  contactIds: readonly string[],
): Promise<BoardCardExtras> {
  const [entered, runs] = await Promise.all([
    loadStageEnteredAtByDeal(orgId, dealIds).catch((err: unknown) => {
      log.warn({ err }, "[board] stageEnteredAt não carregou — cards sem a data.");
      return new Map<string, Date | null>();
    }),
    loadAutomationRunsByContact(orgId, contactIds).catch((err: unknown) => {
      log.warn({ err }, "[board] automationRun não carregou — cards sem automação.");
      return new Map() as AutomationRunsByContact;
    }),
  ]);
  return {
    stageEnteredAt: (dealId) => entered.get(dealId) ?? null,
    automationRun: (deal) => automationRunForDeal(runs, deal),
  };
}
