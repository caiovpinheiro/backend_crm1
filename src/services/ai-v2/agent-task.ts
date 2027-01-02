/**
 * Tarefa que o agente de IA deixa para as pessoas: a ação `create_activity`
 * do turno e a saída "tarefa para a equipe" da agenda (fora das 24 h sem
 * modelo). Nenhum domínio de cliente.
 *
 * `createActivity` exige título e responsável. O título sai da primeira linha
 * do conteúdo (o texto inteiro vai na descrição). O responsável é, nesta ordem:
 *  1. o destino padrão de transferência do agente, se for departamento ou
 *     pessoa com id (departamento de outra org é recusado pelo serviço e cai
 *     no próximo; pessoa de outra org não entra);
 *  2. o dono do negócio;
 *  3. o usuário do próprio agente — a tarefa nunca se perde por falta de dono.
 *
 * Sem repetição: se o mesmo agente já deixou para o mesmo contato uma tarefa
 * com o mesmo título e ela ainda está aberta, não cria outra — devolve a que
 * existe (`deduped`). A checagem e a criação rodam sob uma trava consultiva
 * por contato+agente, então duas passadas concorrentes não duplicam.
 */

import { prisma } from "@/lib/prisma";
import { prismaBase } from "@/lib/prisma-base";
import { getOrgIdOrNull } from "@/lib/request-context";
import type { V2Destination } from "@/lib/ai-v2/types";
import { createActivity, isValidActivityType, updateActivity } from "@/services/activities";
import type { ActivityType } from "@prisma/client";

export const AGENT_TASK_TITLE_MAX = 120;
export const AGENT_TASK_DEFAULT_TITLE = "Tarefa do agente de IA";

/** Primeira linha não vazia do conteúdo, cortada em `AGENT_TASK_TITLE_MAX`. */
export function agentTaskTitle(content: string, fallback = AGENT_TASK_DEFAULT_TITLE): string {
  const first = content.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  if (!first) return fallback;
  if (first.length <= AGENT_TASK_TITLE_MAX) return first;
  return `${first.slice(0, AGENT_TASK_TITLE_MAX - 1).trimEnd()}…`;
}

export type AgentTaskInput = {
  contactId: string;
  dealId?: string | null;
  /** Usuário do agente: autor da tarefa e último responsável possível. */
  agentUserId: string;
  /** Destino padrão de transferência do agente (`config.handoff.defaultDestination`). */
  destination?: V2Destination | null;
  /** Tipo pedido; inválido ou ausente vira `defaultType`. */
  type?: unknown;
  defaultType?: ActivityType;
  content: string;
  title?: string;
  /** Tarefa igual já aberta: acrescenta o conteúdo novo a ela, para o motivo chegar à equipe. */
  appendIfOpen?: boolean;
};

type Assignee = { userId: string | null; departmentId?: string };

async function userInOrg(userId: string): Promise<boolean> {
  const orgId = getOrgIdOrNull();
  if (!orgId) return false;
  const u = await prisma.user.findFirst({ where: { id: userId, organizationId: orgId }, select: { id: true } });
  return !!u;
}

async function dealOwner(dealId: string | null | undefined): Promise<string | null> {
  if (!dealId) return null;
  const d = await prisma.deal.findFirst({ where: { id: dealId }, select: { ownerId: true } });
  return d?.ownerId ?? null;
}

async function fallbackAssignee(input: AgentTaskInput): Promise<Assignee> {
  return { userId: (await dealOwner(input.dealId)) ?? input.agentUserId };
}

async function resolveAssignee(input: AgentTaskInput): Promise<Assignee> {
  const dest = input.destination;
  if (dest?.id && dest.type === "department") return { userId: null, departmentId: dest.id };
  if (dest?.id && dest.type === "user" && (await userInOrg(dest.id))) return { userId: dest.id };
  return fallbackAssignee(input);
}

/**
 * Contato e negócio têm de ser da org da sessão (o `prisma` escopado soma a
 * org ao filtro; sem contexto, ele lança). `createActivity` só confere o
 * departamento: sem isto, um id de outra org viraria vínculo cruzado.
 */
async function assertTargetsInOrg(input: AgentTaskInput): Promise<void> {
  const contact = await prisma.contact.findFirst({ where: { id: input.contactId }, select: { id: true } });
  if (!contact) throw new Error("CONTACT_NOT_IN_ORG");
  if (input.dealId) {
    const deal = await prisma.deal.findFirst({ where: { id: input.dealId }, select: { id: true } });
    if (!deal) throw new Error("DEAL_NOT_IN_ORG");
  }
}

/** Tarefa aberta igual (mesmo agente, contato e título), se houver. */
async function openTwin(contactId: string, agentUserId: string, title: string): Promise<{ id: string; description?: string | null } | null> {
  return prisma.activity.findFirst({
    where: { contactId, createdById: agentUserId, title, completed: false },
    select: { id: true, description: true },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * Roda `fn` com a trava consultiva da chave. `prismaBase` só para a trava:
 * `pg_advisory_xact_lock` não lê nem grava tabela. A leitura e a criação de
 * `fn` vão por outras conexões e confirmam antes de a transação da trava
 * terminar — quem chega depois espera e já enxerga a tarefa criada.
 */
async function withAgentTaskLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return prismaBase.$transaction(
    async (tx) => {
      // raw-sql-revisado: só pg_advisory_xact_lock(hashtext($1)); não lê nem grava tabela de nenhuma organização.
      await tx.$queryRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))::text`, key);
      return fn();
    },
    { timeout: 15_000, maxWait: 5_000 },
  );
}

/** Cria a tarefa. Erro do serviço sobe para quem chamou registrar. */
export async function createAgentTask(input: AgentTaskInput): Promise<{ id: string; deduped?: true }> {
  await assertTargetsInOrg(input);
  const content = input.content.trim();
  const title = agentTaskTitle(input.title?.trim() ? input.title : content);
  const type: ActivityType =
    typeof input.type === "string" && isValidActivityType(input.type) ? input.type : (input.defaultType ?? "TASK");
  const base = {
    type,
    title,
    description: content || null,
    contactId: input.contactId,
    dealId: input.dealId ?? null,
    createdById: input.agentUserId,
  };
  const orgId = getOrgIdOrNull() ?? "";
  return withAgentTaskLock(`agent-task:${orgId}:${input.contactId}:${input.agentUserId}`, async () => {
    const twin = await openTwin(input.contactId, input.agentUserId, title);
    if (twin) {
      if (input.appendIfOpen && content && !twin.description?.includes(content)) {
        await updateActivity(twin.id, { description: [twin.description, content].filter(Boolean).join("\n\n") });
      }
      return { id: twin.id, deduped: true as const };
    }
    const assignee = await resolveAssignee(input);
    try {
      return await createActivity({ ...base, ...assignee });
    } catch (err) {
      // Departamento apagado ou de outra org no destino padrão: não perde a tarefa.
      if (!(err instanceof Error) || err.message !== "INVALID_DEPARTMENT") throw err;
      return createActivity({ ...base, ...(await fallbackAssignee(input)) });
    }
  });
}
