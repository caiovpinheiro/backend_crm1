/**
 * Participantes do modo "leads" (Distribuição por Leads).
 *
 * Configuração INDEPENDENTE do smart (`DistributionResponsible`): status
 * administrativo próprio (ACTIVE/INACTIVE) + peso 0..5. Não herda presença,
 * pausa, expediente, queueLimit, departamento ou tipo do modo smart — editar
 * aqui nunca altera a elegibilidade do outro modo.
 *
 * Cada participante tem 5 slots persistentes (bilhetes, nunca capacidade):
 * entram na urna os slots com `slotIndex < weight`. Peso 0 = não recebe.
 */

import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { getOrgIdOrThrow } from "@/lib/request-context";
import { parseDay } from "@/services/painel-period";

import { isAnyRuleActiveAt, isLeadsDepartmentRulesEnabled, localClock } from "./department-rules";
import {
  describeEligibility,
  getActiveEligibilityOverrides,
  type LeadsEligibilityView,
} from "./eligibility-overrides";

const log = getLogger("distribution.leads.participants");

export const LEADS_SLOT_COUNT = 5;
export const LEADS_NOTE_MAX = 500;

export interface LeadsParticipantView {
  userId: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  status: string;
  weight: number;
  note: string;
  slots: { slotIndex: number; active: boolean; lastAssignedAt: string | null }[];
  /** Total histórico recebido (assignments) — a tela usa o stats do período. */
  totalReceived: number;
  /** Departamentos dos quais é membro (`DepartmentMember`). */
  departments: { id: string; name: string }[];
  /** Recebe lead agora? Considera status, peso, regras por departamento e liberação/pausa manual. */
  eligibility: LeadsEligibilityView;
  createdAt: string;
  updatedAt: string;
}

/**
 * `YYYY-MM-DD` = dia civil em America/Sao_Paulo (início ou fim inclusivo).
 * ISO completo cai no `Date` nativo.
 */
export function parseLeadsDateParam(
  raw: string | null,
  bound: "start" | "end",
): Date | undefined {
  if (!raw) return undefined;
  const day = parseDay(raw, bound === "end");
  if (day) return day;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function emptySlots(): LeadsParticipantView["slots"] {
  return Array.from({ length: LEADS_SLOT_COUNT }, (_, slotIndex) => ({
    slotIndex,
    active: false,
    lastAssignedAt: null,
  }));
}

export async function getLeadsParticipants(now: Date = new Date()): Promise<LeadsParticipantView[]> {
  const orgId = getOrgIdOrThrow();
  const [rulesEnabled, rules, overrides] = await Promise.all([
    isLeadsDepartmentRulesEnabled(),
    prisma.distributionLeadsDepartmentRule.findMany({
      where: { enabled: true },
      select: { departmentId: true, startMinute: true, endMinute: true, weekdays: true, enabled: true },
    }),
    getActiveEligibilityOverrides(now),
  ]);
  const clock = localClock(now);
  const activeDepartmentIds = new Set(
    rules.filter((r) => isAnyRuleActiveAt([r], clock)).map((r) => r.departmentId),
  );
  const eligibilityOf = (userId: string, status: string, weight: number) =>
    describeEligibility({
      status,
      weight,
      rulesEnabled,
      departmentActiveNow: (deptsByUser.get(userId) ?? []).some((d) => activeDepartmentIds.has(d.id)),
      override: overrides.get(userId),
    });

  // User NÃO é org-scoped na Prisma Extension — filtro manual, igual ao smart.
  const [users, participants, received, memberships] = await Promise.all([
    prisma.user.findMany({
      where: {
        type: "HUMAN",
        organizationId: orgId,
        role: "MEMBER",
        isSuperAdmin: false,
        isErased: false,
      },
      orderBy: { name: "asc" },
      select: { id: true, name: true, email: true, avatarUrl: true },
    }),
    prisma.distributionLeadsParticipant.findMany({
      orderBy: { createdAt: "asc" },
      select: {
        userId: true,
        status: true,
        weight: true,
        note: true,
        createdAt: true,
        updatedAt: true,
        slots: {
          orderBy: { slotIndex: "asc" },
          select: { slotIndex: true, lastAssignedAt: true },
        },
      },
    }),
    prisma.distributionLeadsAssignment.groupBy({
      by: ["userId"],
      _count: { _all: true },
    }),
    prisma.departmentMember.findMany({
      where: { organizationId: orgId },
      select: {
        userId: true,
        department: { select: { id: true, name: true } },
      },
    }),
  ]);
  const receivedByUser = new Map(received.map((r) => [r.userId, r._count._all]));
  const configByUser = new Map(participants.map((p) => [p.userId, p]));
  const deptsByUser = new Map<string, { id: string; name: string }[]>();
  for (const m of memberships) {
    if (!m.department) continue;
    const arr = deptsByUser.get(m.userId) ?? [];
    arr.push(m.department);
    deptsByUser.set(m.userId, arr);
  }
  for (const [userId, depts] of deptsByUser) {
    depts.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    deptsByUser.set(userId, depts);
  }

  return users.map((u) => {
    const p = configByUser.get(u.id);
    if (!p) {
      return {
        userId: u.id,
        name: u.name,
        email: u.email,
        avatarUrl: u.avatarUrl,
        status: "INACTIVE",
        weight: 0,
        note: "",
        slots: emptySlots(),
        totalReceived: receivedByUser.get(u.id) ?? 0,
        departments: deptsByUser.get(u.id) ?? [],
        eligibility: eligibilityOf(u.id, "INACTIVE", 0),
        createdAt: "",
        updatedAt: "",
      };
    }
    return {
      userId: u.id,
      name: u.name,
      email: u.email,
      avatarUrl: u.avatarUrl,
      status: p.status,
      weight: p.weight,
      note: p.note ?? "",
      slots: p.slots.map((s) => ({
        slotIndex: s.slotIndex,
        active: p.status === "ACTIVE" && s.slotIndex < p.weight,
        lastAssignedAt: s.lastAssignedAt ? s.lastAssignedAt.toISOString() : null,
      })),
      totalReceived: receivedByUser.get(u.id) ?? 0,
      departments: deptsByUser.get(u.id) ?? [],
      eligibility: eligibilityOf(u.id, p.status, p.weight),
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    };
  });
}

/**
 * Upsert do participante + garantia dos 5 slots (criados na 1ª configuração).
 * Status/peso controlam SOMENTE recebimentos futuros — atribuições passadas
 * e `lastAssignedAt` dos slots são preservados.
 */
export async function upsertLeadsParticipant(args: {
  userId: string;
  status?: "ACTIVE" | "INACTIVE";
  weight?: number;
  note?: string | null;
}): Promise<LeadsParticipantView | null> {
  const orgId = getOrgIdOrThrow();

  // Só operador (MEMBER). Admin/gestor não entram no rodízio de leads.
  const user = await prisma.user.findFirst({
    where: {
      id: args.userId,
      organizationId: orgId,
      type: "HUMAN",
      role: "MEMBER",
      isSuperAdmin: false,
      isErased: false,
    },
    select: { id: true },
  });
  if (!user) return null;

  const note =
    args.note === undefined
      ? undefined
      : (args.note ?? "").trim().slice(0, LEADS_NOTE_MAX) || null;

  await prisma.$transaction(async (tx) => {
    const existing = await tx.distributionLeadsParticipant.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId: args.userId } },
      select: { id: true },
    });
    const row = await tx.distributionLeadsParticipant.upsert({
      where: { organizationId_userId: { organizationId: orgId, userId: args.userId } },
      create: {
        organizationId: orgId,
        userId: args.userId,
        status: args.status ?? "ACTIVE",
        weight: args.weight ?? 0,
        ...(note !== undefined ? { note } : {}),
      },
      update: {
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.weight !== undefined ? { weight: args.weight } : {}),
        ...(note !== undefined ? { note } : {}),
      },
      select: { id: true },
    });
    if (!existing) {
      await tx.distributionLeadsSlot.createMany({
        data: Array.from({ length: LEADS_SLOT_COUNT }, (_, slotIndex) => ({
          organizationId: orgId,
          participantId: row.id,
          slotIndex,
        })),
      });
    }
  });

  const all = await getLeadsParticipants();
  const saved = all.find((p) => p.userId === args.userId) ?? null;
  // Peso > 0 e ACTIVE: havia lead parado na fila (ninguém podia receber).
  if (saved && saved.status === "ACTIVE" && saved.weight > 0) {
    try {
      const { drainLeadsPending } = await import("./pending");
      await drainLeadsPending();
    } catch (e) {
      log.warn({ err: e }, "[leads] drenagem da fila falhou");
    }
  }
  return saved;
}

/** Inclui vários operadores no rodízio numa tacada (mesmo upsert unitário). */
export async function upsertLeadsParticipantsBulk(args: {
  userIds: string[];
  status?: "ACTIVE" | "INACTIVE";
  weight?: number;
}): Promise<{ added: number; skipped: number }> {
  const unique = [...new Set(args.userIds.filter(Boolean))];
  let added = 0;
  let skipped = 0;
  for (const userId of unique) {
    const row = await upsertLeadsParticipant({
      userId,
      status: args.status ?? "ACTIVE",
      weight: args.weight ?? 1,
    });
    if (row) added += 1;
    else skipped += 1;
  }
  return { added, skipped };
}

export interface LeadsStatsResult {
  total: number;
  byUser: { userId: string; name: string | null; count: number }[];
  /** byUser ordenado desc por count. */
  ranking: { userId: string; name: string | null; count: number }[];
}

export async function getLeadsStats(opts: {
  from?: Date;
  to?: Date;
  userId?: string;
}): Promise<LeadsStatsResult> {
  const where = {
    ...(opts.from || opts.to
      ? {
          createdAt: {
            ...(opts.from ? { gte: opts.from } : {}),
            ...(opts.to ? { lte: opts.to } : {}),
          },
        }
      : {}),
    ...(opts.userId ? { userId: opts.userId } : {}),
  };

  const [total, grouped] = await Promise.all([
    prisma.distributionLeadsAssignment.count({ where }),
    prisma.distributionLeadsAssignment.groupBy({
      by: ["userId"],
      where,
      _count: { _all: true },
    }),
  ]);

  const names = await prisma.user.findMany({
    // `User` não é escopado: filtra a org explicitamente (Etapa 1.1).
    where: { id: { in: grouped.map((g) => g.userId) }, organizationId: getOrgIdOrThrow() },
    select: { id: true, name: true },
  });
  const nameByUser = new Map(names.map((u) => [u.id, u.name]));

  const byUser = grouped
    .map((g) => ({
      userId: g.userId,
      name: nameByUser.get(g.userId) ?? null,
      count: g._count._all,
    }))
    .sort((a, b) => a.userId.localeCompare(b.userId));
  const ranking = [...byUser].sort((a, b) => b.count - a.count);

  return { total, byUser, ranking };
}

export interface LeadsHistoryItem {
  id: string;
  createdAt: string;
  userId: string;
  userName: string | null;
  slotIndex: number;
  targetKey: string;
  contactId: string | null;
  dealId: string | null;
  conversationId: string | null;
  /** Nome/telefone do lead para exibição. */
  leadLabel: string | null;
  triggerSource: string;
}

export async function getLeadsHistory(opts: {
  from?: Date;
  to?: Date;
  userId?: string;
  cursor?: string | null;
  limit?: number;
}): Promise<{ items: LeadsHistoryItem[]; nextCursor: string | null; total: number }> {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 50));
  const cursor = (() => {
    if (!opts.cursor) return null;
    const [ts, id] = opts.cursor.split("_");
    const t = Number(ts);
    if (!Number.isFinite(t) || !id) return null;
    return { createdAt: new Date(t), id };
  })();

  const baseWhere = {
    ...(opts.from || opts.to
      ? {
          createdAt: {
            ...(opts.from ? { gte: opts.from } : {}),
            ...(opts.to ? { lte: opts.to } : {}),
          },
        }
      : {}),
    ...(opts.userId ? { userId: opts.userId } : {}),
  };
  const where = cursor
    ? {
        AND: [
          baseWhere,
          {
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          },
        ],
      }
    : baseWhere;

  const [rowsPlus, total] = await Promise.all([
    prisma.distributionLeadsAssignment.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: {
        id: true,
        createdAt: true,
        userId: true,
        slotIndex: true,
        targetKey: true,
        contactId: true,
        dealId: true,
        conversationId: true,
        triggerSource: true,
      },
    }),
    prisma.distributionLeadsAssignment.count({ where: baseWhere }),
  ]);

  const hasMore = rowsPlus.length > limit;
  const rows = hasMore ? rowsPlus.slice(0, limit) : rowsPlus;

  const userIds = [...new Set(rows.map((r) => r.userId))];
  const contactIds = [
    ...new Set(rows.map((r) => r.contactId).filter((id): id is string => Boolean(id))),
  ];
  const [users, contacts] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: userIds }, organizationId: getOrgIdOrThrow() },
      select: { id: true, name: true },
    }),
    contactIds.length
      ? prisma.contact.findMany({
          where: { id: { in: contactIds } },
          select: { id: true, name: true, phone: true },
        })
      : Promise.resolve([]),
  ]);
  const nameByUser = new Map(users.map((u) => [u.id, u.name]));
  const contactById = new Map(contacts.map((c) => [c.id, c]));

  const items: LeadsHistoryItem[] = rows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt.toISOString(),
    userId: r.userId,
    userName: nameByUser.get(r.userId) ?? null,
    slotIndex: r.slotIndex,
    targetKey: r.targetKey,
    contactId: r.contactId,
    dealId: r.dealId,
    conversationId: r.conversationId,
    leadLabel: r.contactId
      ? contactById.get(r.contactId)?.phone ||
        contactById.get(r.contactId)?.name ||
        null
      : null,
    triggerSource: r.triggerSource,
  }));

  const last = rows[rows.length - 1];
  const nextCursor =
    hasMore && last ? `${last.createdAt.getTime()}_${last.id}` : null;
  return { items, nextCursor, total };
}
