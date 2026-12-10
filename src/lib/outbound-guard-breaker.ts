/**
 * Disjuntor automático por organização da trava de última milha.
 *
 * Cada bloqueio (duplicata ou teto) é registrado numa janela da org. Se a
 * janela passa do limiar (padrão: 20 bloqueios em 5 min OU 10 conversas
 * distintas), aciona o kill switch de envio proativo da org pelo MESMO caminho
 * de gravação da rota `/api/settings/proactive-sends` (mesma chave,
 * `bumpCacheVersion`, `audit_logs`), com autor "sistema — disjuntor
 * automático", motivo e validade de retenção de 1 h, e avisa os
 * administradores (push + e-mail). Aciona UMA vez por rajada (reserva atômica
 * entre réplicas). Nunca religa sozinho: retomar é ação humana.
 */
import { getLogger } from "@/lib/logger";
import {
  guardStoreOp,
  type OutboundGuardConfig,
  type OutboundGuardReason,
} from "@/lib/outbound-guard";
import { prismaBase } from "@/lib/prisma-base";
import { runOutsideProactiveSendScope } from "@/lib/proactive-send-guard";
import { applyProactiveSendsStop, type ProactiveStopDb } from "@/lib/proactive-send-stop";
import { withSystemContext } from "@/lib/webhook-context";

const log = getLogger("outbound-guard-breaker");

export const BREAKER_ACTOR_LABEL = "sistema — disjuntor automático";
/** Validade de retenção aplicada no acionamento (h). */
export const BREAKER_HOLD_HOURS = 1;
/** Depois de acionar, o disjuntor não reaciona da mesma org por este tempo (s). */
const TRIP_LOCK_SEC = 600;
/** Teto de membros lidos da janela (o limiar de bloqueios é bem menor). */
const WINDOW_READ_LIMIT = 500;

export type BreakerOutcome = "below" | "tripped" | "already_tripped" | "already_stopped";

/** Registra um bloqueio e, se passou do limiar, aciona o kill switch da org. */
export async function registerOutboundBlock(input: {
  orgId: string;
  /** Conversa (hash do canal+destinatário) do bloqueio. */
  subject: string;
  reason: OutboundGuardReason;
  origin: string;
  cfg: OutboundGuardConfig;
}): Promise<BreakerOutcome> {
  const { orgId, cfg } = input;
  // Teto por conversa conta só para o limiar de conversas DISTINTAS (membro
  // marcado "c|"). Uma conversa sozinha (alertas em lote para o mesmo grupo ou
  // gestor) nunca aciona o disjuntor; laço em muitas conversas aciona.
  const isCap = input.reason === "conversation_cap";
  const members = await guardStoreOp("breaker_record", (s) =>
    s.record(`br:${orgId}`, `${isCap ? "c" : "p"}|${input.subject}`, Date.now(), cfg.breakerWindowSec * 1000, WINDOW_READ_LIMIT),
  );
  const blocks = members.filter((m) => !m.startsWith("c|")).length;
  const conversations = new Set(members.map((m) => m.slice(2))).size;
  if (blocks < cfg.breakerBlocks && conversations < cfg.breakerConversations) return "below";

  const first = await guardStoreOp("breaker_lock", (s) => s.claim(`br-trip:${orgId}`, TRIP_LOCK_SEC));
  if (!first) return "already_tripped";
  // Rajada nova depois de uma retomada humana começa a contar do zero.
  await guardStoreOp("breaker_reset", (s) => s.release(`br:${orgId}`)).catch(() => undefined);

  const reason =
    `Disjuntor automático da trava de envio: ${blocks} bloqueios em ${Math.round(cfg.breakerWindowSec / 60)} min ` +
    `(${conversations} conversas). Envios proativos parados; retomar é ação humana.`;
  let result;
  try {
    result = await applyProactiveSendsStop({
      db: prismaBase as unknown as ProactiveStopDb,
      organizationId: orgId,
      stopped: true,
      holdMaxHours: BREAKER_HOLD_HOURS,
      reason,
      actorId: null,
      actorEmail: BREAKER_ACTOR_LABEL,
      onlyIfRunning: true,
      extraMetadata: {
        automatic: true,
        breaker: { blocks, conversations, windowSec: cfg.breakerWindowSec, lastReason: input.reason, origin: input.origin },
      },
    });
  } catch (err) {
    // Banco falhou: libera a trava para a próxima duplicata tentar de novo.
    await guardStoreOp("breaker_unlock", (st) => st.release(`br-trip:${orgId}`)).catch(() => undefined);
    throw err;
  }
  if (!result.applied) {
    log.info({ org: orgId }, "[outbound-guard] limiar passou, mas o kill switch já estava acionado: nada a fazer");
    return "already_stopped";
  }
  log.error(
    { org: orgId, blocks, conversations, origin: input.origin },
    "[outbound-guard] disjuntor_acionado: kill switch de envio proativo da org acionado",
  );
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope: "outbound_guard.disjuntor_acionado", kind: `${orgId}:${input.origin}` }))
    .catch(() => undefined);
  // Fora do escopo proativo do envio que acabou de ser retido: senão o
  // próprio aviso seria retido pelo kill switch recém-acionado.
  await runOutsideProactiveSendScope(() =>
    notifyAdmins({ orgId, blocks, conversations, windowMinutes: Math.max(1, Math.round(cfg.breakerWindowSec / 60)) }),
  ).catch((err) =>
    log.error({ org: orgId, err: err instanceof Error ? err.message : String(err) }, "[outbound-guard] aviso aos administradores falhou"),
  );
  return "tripped";
}

/** Push (inbox) + e-mail transacional para os administradores humanos da org. */
export async function notifyAdmins(a: {
  orgId: string;
  blocks: number;
  conversations: number;
  windowMinutes: number;
}): Promise<{ admins: number }> {
  const [admins, org] = await Promise.all([
    prismaBase.user.findMany({
      where: { organizationId: a.orgId, role: "ADMIN", type: "HUMAN" },
      select: { id: true, email: true },
    }),
    prismaBase.organization.findUnique({ where: { id: a.orgId }, select: { name: true } }).catch(() => null),
  ]);
  if (admins.length === 0) {
    log.warn({ org: a.orgId }, "[outbound-guard] organização sem administrador para avisar");
    return { admins: 0 };
  }
  const orgName = org?.name ?? "sua organização";
  const [{ sendPushToUsers }, { sendOutboundGuardTrippedEmail }] = await Promise.all([
    import("@/lib/web-push"),
    import("@/lib/mail/send"),
  ]);
  await withSystemContext(a.orgId, async () => {
    await sendPushToUsers(
      admins.map((u) => u.id),
      {
        title: "Envios proativos parados automaticamente",
        body: `${a.blocks} mensagens retidas em ${a.windowMinutes} min (${a.conversations} conversas). Retomar exige ação humana.`,
        url: "/settings",
        tag: `outbound-guard:${a.orgId}`,
        renotify: true,
        data: { kind: "outbound_guard_tripped" },
      },
    ).catch((err) => log.warn({ err: err instanceof Error ? err.message : String(err) }, "[outbound-guard] push falhou"));
  });
  await Promise.all(
    admins
      .filter((u) => u.email)
      .map((u) =>
        sendOutboundGuardTrippedEmail({
          to: u.email,
          organizationName: orgName,
          blocks: a.blocks,
          conversations: a.conversations,
          windowMinutes: a.windowMinutes,
        }),
      ),
  );
  return { admins: admins.length };
}
