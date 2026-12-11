/**
 * Rede de segurança do silêncio (opcional por agente, desligada por padrão).
 *
 * Conversa com o agente de IA como dono, mensagem do cliente sem nenhuma saída
 * (nem da IA, nem de pessoa) há `afterMinutes` e fora da fila: vai para a fila
 * humana pela mesma rota do `stuck-inbound`. Diferente dele, não exige
 * `hasHumanReply=false`: conversa em que uma pessoa já falou, mas que voltou
 * para a IA e calou, também sai.
 *
 * Só age com o agente dono, ligado na configuração do PRÓPRIO agente (cada
 * agente pertence a uma org; a consulta nunca cruza org). Nunca envia
 * mensagem ao cliente. Uma vez fora da IA a conversa não volta a este filtro.
 */

import { prismaBase } from "@/lib/prisma-base";
import { normalizeV2Config } from "@/lib/ai-v2/config";
import { withSystemContext } from "@/lib/webhook-context";
import { executeGenericDepartmentHandoff } from "@/services/ai/department-handoff";
import { upsertV2ConversationState } from "@/services/ai-v2/state";
import { createConversationEvent } from "@/services/conversation-events";
import { getLogger } from "@/lib/logger";

const log = getLogger("ai.silence-safety-net");

export const SILENCE_NET_DEFAULT_MINUTES = 30;
const BATCH_PER_AGENT = 50;

type AgentRow = { id: string; organizationId: string; userId: string; simpleConfig: unknown };
type ConvRow = { conversation_id: string; contact_id: string; last_inbound_at: Date };

export type SilenceNetResult = { agents: number; released: number; failed: number };

/** Minutos da rede deste agente, ou null se estiver desligada (ou a config não ler). */
export function silenceNetMinutes(rawConfig: unknown): number | null {
  try {
    const net = normalizeV2Config(rawConfig).handoff?.silenceSafetyNet;
    if (net?.enabled !== true) return null;
    return net.afterMinutes ?? SILENCE_NET_DEFAULT_MINUTES;
  } catch {
    return null;
  }
}

async function listCandidates(agent: AgentRow, cutoff: Date): Promise<ConvRow[]> {
  // raw-sql-revisado: filtra por organizationId e assignedToId do agente (par vindo do próprio agente); compara colunas entre tabelas, o que o ORM não faz.
  return prismaBase.$queryRaw<ConvRow[]>`
    SELECT c.id AS conversation_id, c."contactId" AS contact_id, c."lastInboundAt" AS last_inbound_at
    FROM "conversations" c
    WHERE c."organizationId" = ${agent.organizationId}::text
      AND c."assignedToId" = ${agent.userId}::text
      AND c.status = 'OPEN'
      AND c."contactId" IS NOT NULL
      AND c."lastInboundAt" IS NOT NULL
      AND c."lastInboundAt" < ${cutoff}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM messages m
        WHERE m."conversationId" = c.id
          AND m.direction = 'out'
          AND COALESCE(m."isPrivate", false) = false
          AND m."messageType" <> 'note'
          AND m."createdAt" > c."lastInboundAt"
      )
      AND NOT EXISTS (
        SELECT 1 FROM distribution_pending dp
        WHERE dp.status = 'PENDING'
          AND (dp."conversationId" = c.id OR dp."contactId" = c."contactId")
      )
    ORDER BY c."lastInboundAt" ASC, c.id ASC
    LIMIT ${BATCH_PER_AGENT};
  `;
}

/**
 * Reconfere, logo antes do handoff, que a conversa continua sendo da IA, aberta,
 * sem novo inbound e sem nenhuma saída depois do `lastInboundAt` da foto. A lista
 * é uma foto: até a última linha do lote a janela chega a vários segundos, e
 * nesse meio tempo uma pessoa pode ter pego a conversa ou a IA ter respondido.
 */
async function stillSilentAndOwnedByAgent(agent: AgentRow, row: ConvRow): Promise<boolean> {
  const hit = await prismaBase.conversation.findFirst({
    where: {
      id: row.conversation_id,
      organizationId: agent.organizationId,
      assignedToId: agent.userId,
      status: "OPEN",
      lastInboundAt: row.last_inbound_at,
      messages: {
        none: {
          direction: "out",
          messageType: { not: "note" },
          isPrivate: false,
          createdAt: { gt: row.last_inbound_at },
        },
      },
    },
    select: { id: true },
  });
  return hit !== null;
}

export async function releaseSilentAiConversations(
  opts: { now?: Date; organizationId?: string | null; apply?: boolean } = {},
): Promise<SilenceNetResult> {
  const now = opts.now ?? new Date();
  const apply = opts.apply ?? true;
  const out: SilenceNetResult = { agents: 0, released: 0, failed: 0 };

  const agents = (await prismaBase.aIAgentConfig.findMany({
    where: {
      active: true,
      engine: "simple",
      simpleConfig: { path: ["handoff", "silenceSafetyNet", "enabled"], equals: true },
      ...(opts.organizationId ? { organizationId: opts.organizationId } : {}),
      user: { type: "AI" },
    },
    select: { id: true, organizationId: true, userId: true, simpleConfig: true },
  })) as AgentRow[];

  for (const agent of agents) {
    const minutes = silenceNetMinutes(agent.simpleConfig);
    if (minutes === null) continue;
    out.agents++;
    const cutoff = new Date(now.getTime() - minutes * 60_000);
    const rows = await listCandidates(agent, cutoff);
    if (!apply) {
      out.released += rows.length;
      continue;
    }
    for (const row of rows) {
      try {
        const proceed = await withSystemContext(agent.organizationId, async () => {
          if (!(await stillSilentAndOwnedByAgent(agent, row))) return false;
          await executeGenericDepartmentHandoff({
            conversationId: row.conversation_id,
            contactId: row.contact_id,
            reason: `IA em silêncio há ${minutes} min — rede de segurança do silêncio`,
          });
          // Dono "pessoa" no estado, como na soltura da regra e na rota de
          // transferência. Sem isso, com a distribuição desligada ou fila sem
          // ninguém elegível, o resolver devolve a conversa sem responsável à IA
          // na próxima mensagem do cliente.
          await upsertV2ConversationState({
            organizationId: agent.organizationId,
            conversationId: row.conversation_id,
            agentId: agent.id,
            owner: "pessoa",
          });
          await createConversationEvent({
            conversationId: row.conversation_id,
            action: "transferencia",
            text: `IA sem nenhuma saída há ${minutes} min: conversa enviada para a fila da equipe`,
            actor: "Agente IA",
            authorType: "bot",
            dedupeStartsWith: ["IA sem nenhuma saída há"],
            dedupeWindowMs: 10 * 60 * 1000,
          }).catch(() => null);
          return true;
        });
        if (!proceed) {
          log.info({ conv: row.conversation_id }, "[silence-net] conversa mudou desde a consulta: não solta");
          continue;
        }
        out.released++;
      } catch (err) {
        out.failed++;
        log.error(
          { conv: row.conversation_id, err: err instanceof Error ? err.message : err },
          "[silence-net] falha ao soltar a conversa",
        );
      }
    }
  }
  if (apply && (out.released > 0 || out.failed > 0)) log.info(out, "[silence-net] resumo");
  return out;
}
