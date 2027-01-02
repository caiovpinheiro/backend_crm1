/**
 * Turn Manager — agrupamento persistente de inbound para o Agente IA.
 *
 * O cliente manda "Oi" / "preciso" / "de ajuda" / "com minha cadastro" em
 * quatro bolhas. Cada bolha continua sendo uma `Message` própria no banco
 * (nada é fundido, nada é sobrescrito); o `ConversationTurn` só REFERENCIA
 * os ids e materializa o texto concatenado quando o turno estabiliza. A IA
 * roda UMA vez, sobre o texto agregado.
 *
 * Diferença central em relação ao `inbound-debounce` antigo: a fonte de
 * verdade é o BANCO, não um `Map` de processo com `setTimeout`. Restart,
 * deploy, crash, worker diferente, múltiplas réplicas e retry convergem
 * para o mesmo estado porque todo mundo lê a mesma linha. O `setTimeout`
 * daqui é fast path de latência — se o processo morrer, o sweeper
 * (`turn-sweeper.ts`) encontra o turno pelo estado no banco.
 *
 * Estados: RECEIVING/STABILIZING (acumulando) → READY (janela venceu) →
 * PROCESSING (claim atômico) → COMPLETED | FAILED, ou INVALIDATED quando
 * um humano assume antes de a IA falar.
 */

import { recordAiInboundSkip } from "@/services/ai-v2/inbound-skip";
import os from "node:os";

import { Prisma, type ConversationTurn } from "@prisma/client";

import { getOrgSetting } from "@/lib/org-settings";
import { prisma } from "@/lib/prisma";
import { probeInboundMedia } from "@/lib/ai-agents/media-placeholder";
import { prismaBase } from "@/lib/prisma-base";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { queueOnlyV2Agent, resolveV2AgentForConversation } from "@/services/ai-v2/agent-resolver";
import { getOrgIdOrNull } from "@/lib/request-context";
import { withSystemContext } from "@/lib/webhook-context";
import { isContactAllowedForAi } from "@/services/ai/phone-allowlist";
import { llmMaxAttempts, llmTimeoutMs } from "@/services/ai/llm-retry";
import {
  claimInboundMessageForAi,
  collectUnansweredInboundText,
} from "@/services/ai/inbound-debounce";
import { getLogger } from "@/lib/logger";

const log = getLogger("ai.turn-manager");

/** Piso da janela de debounce — o mesmo do debounce antigo. Debounce 0 */
/** gera uma resposta por bolha (triplica "vou te conectar"). */
export const TURN_DEBOUNCE_FLOOR_MS = 1500;

export const DEFAULT_TURN_DEBOUNCE_MS = 1500;
export const DEFAULT_TURN_MAX_WAIT_MS = 8000;

/** Status em que o turno ainda acumula mensagens (sentinela `openKey`). */
export const TURN_ACCUMULATING_STATUSES = [
  "RECEIVING",
  "STABILIZING",
  "READY",
] as const;

/**
 * Ingest de origem. `webchat`: o envio é decidido pela conversa em
 * `sendAgentMessage` (grava a resposta para o widget, nunca Meta).
 */
export type TurnChannel = "meta" | "baileys" | "messaging" | "webchat";

export type InboundTurnInput = {
  conversationId: string;
  contactId: string;
  /** ID da Message persistida. Sem ele não há o que referenciar. */
  messageId?: string | null;
  /** Texto da bolha atual (fallback quando a Message não tem content). */
  userMessage: string;
  channel: TurnChannel;
  /** Quando false, não agenda (ex.: mensagem de sistema). */
  eligible?: boolean;
  /** Organização do chamador, quando já a tem (poupa a consulta ao gravar skips). */
  organizationId?: string | null;
};

/** Motivo estruturado (`ai_inbound_skips`) de mensagem que não virou turno. */
function recordInboundSkip(input: InboundTurnInput, reason: string): void {
  recordAiInboundSkip({
    organizationId: input.organizationId ?? null,
    conversationId: input.conversationId,
    contactId: input.contactId,
    messageId: input.messageId ?? null,
    reason,
  });
}

/**
 * Sem agente v2: só registra quando a conversa não é de pessoa (conversa de
 * pessoa sem IA é o esperado e não deve gerar linha).
 */
async function recordNoV2AgentSkip(input: InboundTurnInput): Promise<void> {
  try {
    const conv = await prismaBase.conversation.findUnique({
      where: { id: input.conversationId },
      select: { assignedTo: { select: { type: true } } },
    });
    if (conv?.assignedTo?.type === "HUMAN") return;
    recordInboundSkip(input, "no_v2_agent");
  } catch {
    /* best-effort */
  }
}

function logTurn(event: string, payload: Record<string, unknown>) {
  log.info({ event, ...payload }, `[ai-turn] ${event}`);
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Flag de rollout. Default OFF: o comportamento antigo continua sendo o */
/** caminho de produção até o Turn Manager ser validado em DEV. */
export function isTurnManagerEnabled(): boolean {
  const raw = (process.env.AI_TURN_MANAGER ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

/**
 * Teto de tempo em PROCESSING antes do turno ser considerado travado. Padrão:
 * o pior caso do modelo (tentativas × tempo de cada uma) + 60 s de checagem,
 * envio e digitação. Com 120 s fixos, um turno lento (3×60 s) era retomado
 * por outro processo enquanto o primeiro ainda respondia.
 */
export function turnStaleMs(): number {
  return envInt("AI_TURN_STALE_MS", llmMaxAttempts() * llmTimeoutMs() + 60_000);
}

/** Tentativas de processamento antes do turno virar FAILED. */
export function turnMaxAttempts(): number {
  return envInt("AI_TURN_MAX_ATTEMPTS", 3);
}

/**
 * Idade máxima da última mensagem do cliente para um turno recuperado (queda
 * do processo, deploy) ainda ser respondido pela IA. Passado disso a resposta
 * chegaria fora de contexto: o turno é descartado e a conversa fica para a
 * equipe; se o cliente escrever de novo, a IA responde normalmente. Padrão 2 h.
 */
export function turnMaxAgeMs(): number {
  return envInt("AI_TURN_MAX_AGE_MS", 2 * 60 * 60 * 1000);
}

export function isTurnExpired(
  turn: { lastMessageAt: Date },
  now = Date.now(),
): boolean {
  return now - turn.lastMessageAt.getTime() > turnMaxAgeMs();
}

/** Identidade do processo que faz o claim (diagnóstico de turno travado). */
export function workerIdentity(): string {
  return `${os.hostname()}:${process.pid}`;
}

/**
 * Janelas efetivas do turno. Resolvidas no INGEST (onde há
 * RequestContext) e congeladas na linha — o sweeper roda cross-org e não
 * teria como ler org setting sem um lookup por turno.
 */
export async function resolveTurnWindows(): Promise<{
  debounceMs: number;
  maxWaitMs: number;
}> {
  const envDebounce = envInt("AI_TURN_DEBOUNCE_MS", DEFAULT_TURN_DEBOUNCE_MS);
  const envMaxWait = envInt("AI_TURN_MAX_WAIT_MS", DEFAULT_TURN_MAX_WAIT_MS);

  let debounceMs = envDebounce;
  try {
    // Reaproveita a semântica do setting que já existe (o debounce antigo
    // lia a mesma chave, com o mesmo piso de 1500ms).
    const raw = await getOrgSetting("ai.inboundDebounceMs");
    if (raw) {
      const n = Number.parseInt(raw, 10);
      if (Number.isFinite(n) && n >= 0 && n <= 30_000) {
        debounceMs = n;
      }
    }
  } catch {
    /* fora de RequestContext — fica no valor de env */
  }

  debounceMs = Math.max(TURN_DEBOUNCE_FLOOR_MS, debounceMs);
  // MAX_WAIT abaixo do debounce tornaria a janela inútil (o teto venceria
  // antes de qualquer agrupamento acontecer).
  const maxWaitMs = Math.max(envMaxWait, debounceMs * 2);
  return { debounceMs, maxWaitMs };
}

function readMessageIds(value: Prisma.JsonValue | null): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

/** Instante em que o turno pode ser promovido a READY. */
export function turnDueAt(turn: {
  firstMessageAt: Date;
  lastMessageAt: Date;
  debounceMs: number;
  maxWaitMs: number;
}): number {
  const byDebounce = turn.lastMessageAt.getTime() + turn.debounceMs;
  const byMaxWait = turn.firstMessageAt.getTime() + turn.maxWaitMs;
  return Math.min(byDebounce, byMaxWait);
}

export function isTurnDue(
  turn: {
    firstMessageAt: Date;
    lastMessageAt: Date;
    debounceMs: number;
    maxWaitMs: number;
  },
  now = Date.now(),
): boolean {
  return now >= turnDueAt(turn);
}

// ── Ingest ──────────────────────────────────────────────────

export type AppendResult = {
  turnId: string;
  /** true quando a mensagem abriu um turno novo. */
  created: boolean;
  dueAt: number;
};

/**
 * Anexa a mensagem ao turno que está acumulando na conversa, ou abre um
 * novo. Seguro sob concorrência: o append é um `updateMany` guardado por
 * status, e a criação depende do UNIQUE (organizationId, openKey) — dois
 * ingests simultâneos não conseguem abrir dois turnos, o perdedor toma
 * P2002 e volta pelo caminho de append.
 */
export async function appendToOpenTurn(
  input: InboundTurnInput,
): Promise<AppendResult | null> {
  const windows = await resolveTurnWindows();
  const now = new Date();

  // 3 voltas cobrem o pior caso realista: append perde a corrida com o
  // claim (turno saiu de READY), create perde para outro ingest, e o
  // append seguinte já encontra o turno do vencedor.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const open = await prisma.conversationTurn.findFirst({
      where: {
        conversationId: input.conversationId,
        status: { in: [...TURN_ACCUMULATING_STATUSES] },
      },
      orderBy: { createdAt: "desc" },
    });

    if (open) {
      const ids = readMessageIds(open.messageIds);
      if (input.messageId && ids.includes(input.messageId)) {
        // Reentrância (webhook repetido que passou o claim de Redis).
        return { turnId: open.id, created: false, dueAt: turnDueAt(open) };
      }
      const nextIds = input.messageId ? [...ids, input.messageId] : ids;

      // Guardado por status: se o sweeper claimou o turno no meio (READY →
      // PROCESSING), count = 0 e a próxima volta abre um turno novo. Volta
      // para RECEIVING porque a janela de debounce reinicia a cada bolha —
      // um turno já READY que recebe mensagem não pode rodar sem ela.
      const updated = await prisma.conversationTurn.updateMany({
        where: {
          id: open.id,
          status: { in: [...TURN_ACCUMULATING_STATUSES] },
        },
        data: {
          status: "RECEIVING",
          readyAt: null,
          messageIds: nextIds as unknown as Prisma.InputJsonValue,
          lastMessageAt: now,
        },
      });
      if (updated.count === 1) {
        logTurn("appended", {
          turnId: open.id,
          conversationId: input.conversationId,
          messageId: input.messageId ?? null,
          messageCount: nextIds.length,
        });
        return {
          turnId: open.id,
          created: false,
          dueAt: turnDueAt({
            firstMessageAt: open.firstMessageAt,
            lastMessageAt: now,
            debounceMs: open.debounceMs,
            maxWaitMs: open.maxWaitMs,
          }),
        };
      }
      continue;
    }

    try {
      const created = await prisma.conversationTurn.create({
        data: withOrgFromCtx({
          conversationId: input.conversationId,
          contactId: input.contactId,
          channel: input.channel,
          status: "RECEIVING" as const,
          // Sentinela do turno acumulando (ver comentário no schema).
          openKey: input.conversationId,
          messageIds: (input.messageId
            ? [input.messageId]
            : []) as unknown as Prisma.InputJsonValue,
          debounceMs: windows.debounceMs,
          maxWaitMs: windows.maxWaitMs,
          firstMessageAt: now,
          lastMessageAt: now,
        }),
      });
      logTurn("created", {
        turnId: created.id,
        conversationId: input.conversationId,
        contactId: input.contactId,
        channel: input.channel,
        messageId: input.messageId ?? null,
        debounceMs: windows.debounceMs,
        maxWaitMs: windows.maxWaitMs,
      });
      return {
        turnId: created.id,
        created: true,
        dueAt: turnDueAt({
          firstMessageAt: now,
          lastMessageAt: now,
          debounceMs: windows.debounceMs,
          maxWaitMs: windows.maxWaitMs,
        }),
      };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Outro ingest abriu o turno primeiro — próxima volta faz append.
      logTurn("create_race", {
        conversationId: input.conversationId,
        attempt: attempt + 1,
      });
    }
  }

  logTurn("append_gave_up", { conversationId: input.conversationId });
  return null;
}

type RequeueableStatus = "RECEIVING" | "STABILIZING" | "READY" | "PROCESSING";

/**
 * PROCESSING → READY. Volta a ser o turno acumulando da conversa (sentinela
 * `openKey`) para juntar a próxima bolha do cliente — a menos que o cliente
 * já tenha aberto um turno novo enquanto este estava parado. A sentinela é
 * dele (UNIQUE organizationId+openKey): este fica READY sem ela e roda antes
 * do novo, um por vez, como em `requeueTurnForAssignee`. Antes o UPDATE
 * sempre gravava a sentinela, estourava a constraint e a exceção derrubava o
 * tick inteiro do sweeper — nenhum turno preso era recuperado.
 */
export async function requeueProcessingTurn(args: {
  where: Prisma.ConversationTurnWhereInput;
  conversationId: string;
  data?: Prisma.ConversationTurnUpdateManyMutationInput;
}): Promise<boolean> {
  const where = { ...args.where, status: "PROCESSING" as const };
  const data = {
    ...args.data,
    status: "READY" as const,
    claimedBy: null,
    claimedAt: null,
  };
  try {
    const res = await prismaBase.conversationTurn.updateMany({
      where,
      data: { ...data, openKey: args.conversationId },
    });
    return res.count === 1;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const res = await prismaBase.conversationTurn.updateMany({
      where,
      data: { ...data, openKey: null },
    });
    if (res.count === 1) {
      logTurn("requeued_behind_open_turn", { conversationId: args.conversationId });
    }
    return res.count === 1;
  }
}

/**
 * Descarta um turno velho demais para a IA responder (`turnMaxAgeMs`). Só o
 * sweeper chama: o caminho normal (fast path) nunca tem turno antigo.
 */
export async function expireTurn(
  turn: { id: string; conversationId: string; lastMessageAt: Date; organizationId?: string },
  fromStatuses: readonly RequeueableStatus[],
): Promise<boolean> {
  const ageMin = Math.round((Date.now() - turn.lastMessageAt.getTime()) / 60_000);
  const res = await prismaBase.conversationTurn.updateMany({
    where: { id: turn.id, status: { in: [...fromStatuses] } },
    data: {
      status: "INVALIDATED",
      completedAt: new Date(),
      openKey: null,
      claimedBy: null,
      claimedAt: null,
      lastError: `expired: última mensagem do cliente há ${ageMin} min (teto ${Math.round(turnMaxAgeMs() / 60_000)} min)`,
    },
  });
  if (res.count === 1) {
    logTurn("expired", { turnId: turn.id, conversationId: turn.conversationId, ageMin });
    if (turn.organizationId && fromStatuses.includes("PROCESSING")) {
      await reviveAbsorbedTurns({ id: turn.id, organizationId: turn.organizationId, conversationId: turn.conversationId });
    }
  }
  return res.count === 1;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code: string }).code === "P2002"
  );
}

/**
 * Entrypoint dos 3 ingests de inbound (meta-webhook, messaging, baileys).
 * Substitui `scheduleAiReply` nos call sites; com a flag desligada
 * delega para o debounce antigo, então NÃO existem dois debounces
 * concorrentes — só um caminho ativo por vez.
 */
export async function onInboundMessageForAi(
  input: InboundTurnInput,
): Promise<void> {
  // Comando de teste ANTES de qualquer coisa — inclusive da allowlist e da
  // escolha entre turno e debounce. É o único ponto por onde os 3 ingests
  // passam, então o comando funciona igual no Meta, no Baileys e no
  // Messenger/Instagram, e vale mesmo quando a conversa ainda não é da IA.
  // Telefone não autorizado devolve `false` e a mensagem segue o fluxo
  // normal: nada na resposta revela que o comando existe.
  // `#reset` (motor v2): recomeça o atendimento para quem está testando.
  // Mesmo sigilo dos comandos de teste: número não autorizado segue normal.
  // Webchat fica de fora: o telefone do visitante é digitado (não prova
  // que ele é o testador autorizado).
  const { isV2ResetCommand, isV2ResetTotalCommand } = await import("@/services/ai-v2/reset");
  if (input.channel !== "webchat" && isV2ResetCommand(input.userMessage)) {
    const { handleV2ResetCommand } = await import("@/services/ai-v2/reset");
    const consumed = await handleV2ResetCommand({
      conversationId: input.conversationId,
      contactId: input.contactId,
      messageId: input.messageId,
      channel: input.channel,
      total: isV2ResetTotalCommand(input.userMessage),
    }).catch((err) => {
      log.error({ err }, "[ai-v2] #reset falhou");
      return false;
    });
    if (consumed) return;
  }

  if (input.userMessage?.trim()) {
    try {
      const { shouldSkipNewAiForIdleInbound } = await import(
        "@/services/ai/idle-inbound"
      );
      if (
        await shouldSkipNewAiForIdleInbound({
          conversationId: input.conversationId,
          userMessage: input.userMessage,
        })
      ) {
        logTurn("skip_idle_inbound", {
          conversationId: input.conversationId,
          contactId: input.contactId,
        });
        recordInboundSkip(input, "idle_inbound");
        return;
      }
    } catch (e) {
      log.error({ err: e }, "[ai-turn] idle inbound check failed");
    }
  }

  if (input.eligible === false) {
    logTurn("skip_ineligible", { conversationId: input.conversationId, messageId: input.messageId ?? null });
    recordInboundSkip(input, "ineligible");
    return;
  }
  if (!input.userMessage?.trim() && !input.messageId) {
    logTurn("skip_empty", { conversationId: input.conversationId });
    return;
  }

  // Allowlist ANTES de resolver o agente v2: o resolver atribui a conversa
  // à IA, e um contato fora da allowlist ficava preso num agente que nunca
  // responde. Os dois caminhos (turno e debounce antigo) já descartavam
  // esse contato, então sair aqui não muda o que a IA responde.
  try {
    const allowed = await isContactAllowedForAi(input.contactId);
    if (!allowed) {
      logTurn("skip_allowlist", {
        conversationId: input.conversationId,
        contactId: input.contactId,
      });
      recordInboundSkip(input, "allowlist");
      return;
    }
  } catch (e) {
    log.error({ err: e }, "[ai-turn] phone allowlist check failed — blocking");
    return;
  }

  const simpleAgent = await resolveV2AgentForConversation(
    input.conversationId,
  );
  // Sem agente v2 para a conversa, não há quem responder.
  if (!simpleAgent) {
    void recordNoV2AgentSkip(input);
    return;
  }

  // Claim por messageId (webhook repetido / multi-pod). Continua sendo o
  // mesmo claim Redis do debounce antigo: barra o reprocessamento ANTES
  // de encostar no banco.
  const claimed = await claimInboundMessageForAi(input.messageId);
  if (!claimed) return;

  const appended = await appendToOpenTurn(input);
  if (!appended) {
    recordInboundSkip(input, "append_to_turn_none");
    return;
  }

  armFastPath(appended.turnId, appended.dueAt);
  // Todo processo que ingere inbound também varre. O claim atômico torna a
  // concorrência inofensiva, e isso garante que o turno tenha quem o
  // promova mesmo em ambiente que não sobe worker dedicado (DEV com só
  // `APP_MODE=api`). Import dinâmico: o sweeper importa este módulo.
  void import("@/services/ai/turn-sweeper")
    .then(({ startAiTurnSweeper }) =>
      startAiTurnSweeper({ force: Boolean(simpleAgent) }),
    )
    .catch(() => {
      /* fast path + cron cobrem */
    });
}

// ── Fast path (só latência) ─────────────────────────────────

const fastPathTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Agenda um tick local para o instante em que o turno vence. É OTIMIZAÇÃO:
 * sem isso o turno ainda é promovido pelo sweeper (que varre o banco), só
 * com a latência do intervalo do tick. Se o processo morrer, o timer morre
 * com ele e nada se perde.
 */
export function armFastPath(turnId: string, dueAt: number): void {
  const existing = fastPathTimers.get(turnId);
  if (existing) clearTimeout(existing);

  const delay = Math.max(0, dueAt - Date.now());
  const timer = setTimeout(() => {
    fastPathTimers.delete(turnId);
    void promoteAndDispatchTurn(turnId).catch((err) => {
      log.error(
        { turnId, err: err instanceof Error ? err.message : String(err) },
        "[ai-turn] fast path falhou",
      );
    });
  }, delay);
  timer.unref?.();
  fastPathTimers.set(turnId, timer);

  // STABILIZING = "tem dispatch armado". Puro diagnóstico: o sweeper trata
  // RECEIVING e STABILIZING igual.
  void prisma.conversationTurn
    .updateMany({
      where: { id: turnId, status: "RECEIVING" },
      data: { status: "STABILIZING" },
    })
    .catch(() => {
      /* diagnóstico — não vale derrubar o ingest */
    });
}

/** Limpa timers locais (usado em teardown de teste / shutdown). */
export function clearFastPathTimers(): void {
  for (const timer of fastPathTimers.values()) clearTimeout(timer);
  fastPathTimers.clear();
}

/**
 * Verifica se a conversa está atribuída a um agente que usa o motor
 * simples (v2). Se não houver assignee, a v1 continua responsável.
 */
async function isSimpleEngineTurn(conversationId: string): Promise<boolean> {
  try {
    const conv = (await (prismaBase as unknown as {
      conversation: { findUnique: (args: unknown) => Promise<unknown> };
    }).conversation.findUnique({
      where: { id: conversationId },
      select: {
        assignedTo: {
          select: {
            aiAgentConfig: { select: { engine: true } },
          },
        },
      },
    })) as { assignedTo?: { aiAgentConfig?: { engine?: string } } } | null;
    return conv?.assignedTo?.aiAgentConfig?.engine === "simple";
  } catch (err) {
    log.error(
      { conversationId, err: err instanceof Error ? err.message : String(err) },
      "[ai-turn] isSimpleEngineTurn falhou",
    );
    return false;
  }
}

// ── Promoção / claim / processamento ────────────────────────

/**
 * Promove o turno a READY (materializando `aggregatedText`) e tenta
 * processá-lo. Idempotente: o `updateMany` é guardado por status, então
 * fast path e sweeper podem chamar ao mesmo tempo sem rodar duas vezes.
 */
export async function promoteAndDispatchTurn(turnId: string): Promise<boolean> {
  const turn = await prismaBase.conversationTurn.findUnique({
    where: { id: turnId },
  });
  if (!turn) return false;

  if (turn.status === "READY") {
    return dispatchReadyTurn(turn.id, turn.organizationId);
  }
  if (turn.status !== "RECEIVING" && turn.status !== "STABILIZING") {
    return false;
  }
  if (!isTurnDue(turn)) {
    // Chegou mensagem depois do timer ser armado: o due mudou. Rearma.
    armFastPath(turn.id, turnDueAt(turn));
    return false;
  }

  const promoted = await promoteTurnToReady(turn.id, turn.organizationId);
  if (!promoted) return false;
  return dispatchReadyTurn(turn.id, turn.organizationId);
}

/**
 * RECEIVING/STABILIZING → READY, com o texto agregado materializado.
 * Só um promotor vence (guarda por status), o resto vê count = 0.
 */
export async function promoteTurnToReady(
  turnId: string,
  organizationId: string,
): Promise<boolean> {
  const turn = await prismaBase.conversationTurn.findUnique({
    where: { id: turnId },
  });
  if (!turn) return false;

  const aggregatedText = await buildAggregatedText(
    organizationId,
    readMessageIds(turn.messageIds),
  );

  const res = await prismaBase.conversationTurn.updateMany({
    where: {
      id: turnId,
      organizationId,
      status: { in: ["RECEIVING", "STABILIZING"] },
    },
    data: {
      status: "READY",
      readyAt: new Date(),
      aggregatedText,
    },
  });
  if (res.count !== 1) return false;

  logTurn("ready", {
    turnId,
    conversationId: turn.conversationId,
    messageCount: readMessageIds(turn.messageIds).length,
    waitedMs: Date.now() - turn.firstMessageAt.getTime(),
    textLength: aggregatedText.length,
  });
  return true;
}

/**
 * Concatena o conteúdo das Messages do turno na ordem em que foram
 * ingeridas. Lê as linhas originais — o turno nunca reescreve `Message`.
 */
export async function buildAggregatedText(
  organizationId: string,
  messageIds: string[],
): Promise<string> {
  if (messageIds.length === 0) return "";

  const rows = await prismaBase.message.findMany({
    where: { organizationId, id: { in: messageIds } },
    select: { id: true, content: true, authorType: true, messageType: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));

  const parts: string[] = [];
  for (const id of messageIds) {
    const row = byId.get(id);
    if (!row) continue;
    if (row.authorType === "bot" || row.authorType === "system") continue;
    if (row.messageType === "note") continue;
    let text = (row.content ?? "").trim();
    // Mídia sem texto gravado: marcador pelo tipo, no formato `[tipo]` que
    // `media-placeholder` reconhece (o mesmo que um dos canais grava).
    if (!text) {
      const kind = probeInboundMedia({ content: null, messageType: row.messageType }).kind;
      if (kind === "audio" || kind === "image" || kind === "document") text = `[${row.messageType}]`;
    }
    if (text) parts.push(text);
  }
  return parts.join("\n");
}

/**
 * Tipo da última bolha do turno (texto, áudio, imagem…). O motor v2 decide
 * a política de mídia por ele — sem isso "áudio → transferir" nunca disparava.
 */
async function lastMessageType(
  organizationId: string,
  messageIds: string[],
): Promise<string | undefined> {
  const lastId = messageIds[messageIds.length - 1];
  if (!lastId) return undefined;
  const row = await prismaBase.message.findFirst({
    where: { organizationId, id: lastId },
    select: { messageType: true },
  });
  return row?.messageType ?? undefined;
}

/**
 * Claim atômico READY → PROCESSING. `updateMany` + checagem de count é o
 * equivalente Prisma do `UPDATE ... WHERE status='READY' RETURNING *`:
 * o Postgres serializa os dois UPDATEs na mesma linha e o perdedor vê
 * count = 0. Só um worker processa o turno.
 *
 * O claim também LIMPA `openKey` — a partir daqui a conversa volta a
 * aceitar um turno novo, que é o que faz mensagem durante PROCESSING não
 * se perder nem contaminar o turno em voo.
 */
export async function claimTurn(
  turnId: string,
  organizationId: string,
  claimedBy = workerIdentity(),
): Promise<ConversationTurn | null> {
  // Um turno por vez em cada conversa: o turno aberto durante PROCESSING
  // fica READY (e continua juntando bolhas) até o anterior terminar. Antes
  // os dois rodavam juntos, ambos como "primeiro turno", e o cliente
  // recebia duas respostas e o mesmo material duas vezes.
  const pending = await prismaBase.conversationTurn.findUnique({
    where: { id: turnId },
  });
  if (!pending || pending.status !== "READY") {
    logTurn("claim_lost", { turnId, claimedBy });
    return null;
  }
  if ((await otherLiveTurns(pending.conversationId, turnId)).length > 0) {
    logTurn("claim_deferred", { turnId, conversationId: pending.conversationId });
    return null;
  }

  const res = await prismaBase.conversationTurn.updateMany({
    where: { id: turnId, organizationId, status: "READY" },
    data: {
      status: "PROCESSING",
      claimedBy,
      claimedAt: new Date(),
      openKey: null,
    },
  });
  if (res.count !== 1) {
    logTurn("claim_lost", { turnId, claimedBy });
    return null;
  }
  const turn = await prismaBase.conversationTurn.findUnique({
    where: { id: turnId },
  });
  // Dois claims da mesma conversa ao mesmo tempo: quem gravou por último vê
  // o outro. Fica o turno mais antigo; o mais novo volta a READY.
  if (turn) {
    const rivals = await otherLiveTurns(turn.conversationId, turnId);
    if (rivals.some((r) => r.createdAt.getTime() < turn.createdAt.getTime() || (r.createdAt.getTime() === turn.createdAt.getTime() && r.id < turn.id))) {
      await requeueProcessingTurn({
        where: { id: turnId, organizationId, claimedBy },
        conversationId: turn.conversationId,
      });
      logTurn("claim_deferred", { turnId, conversationId: turn.conversationId });
      return null;
    }
  }
  if (turn) logTurn("claimed", { turnId, claimedBy });
  return turn;
}

/** Outros turnos da conversa em PROCESSING e ainda vivos (dentro do teto). */
async function otherLiveTurns(
  conversationId: string,
  turnId: string,
): Promise<Array<{ id: string; createdAt: Date }>> {
  const cutoff = Date.now() - turnStaleMs();
  const rows = await prismaBase.conversationTurn.findMany({
    where: { conversationId, status: "PROCESSING" },
    select: { id: true, createdAt: true, claimedAt: true },
  });
  return rows.filter(
    (r) => r.id !== turnId && r.claimedAt != null && new Date(r.claimedAt).getTime() >= cutoff,
  );
}

/**
 * A conversa passou para outro agente de IA no meio do turno: as mesmas
 * mensagens viram um turno novo, pronto, para o novo responsável responder
 * sem o cliente precisar escrever de novo. Roda quando o turno atual
 * terminar (um por vez na conversa). Devolve o id do turno novo.
 */
export async function requeueTurnForAssignee(turnId: string): Promise<string | null> {
  const t = await prismaBase.conversationTurn.findUnique({ where: { id: turnId } });
  if (!t) return null;
  const now = new Date();
  const created = await prismaBase.conversationTurn.create({
    data: {
      organizationId: t.organizationId,
      conversationId: t.conversationId,
      contactId: t.contactId,
      channel: t.channel,
      status: "READY",
      // Fora do "acumulando": não disputa o turno que o cliente abrir agora.
      openKey: null,
      messageIds: t.messageIds as Prisma.InputJsonValue,
      aggregatedText: t.aggregatedText,
      debounceMs: t.debounceMs,
      maxWaitMs: t.maxWaitMs,
      firstMessageAt: t.firstMessageAt,
      lastMessageAt: t.lastMessageAt,
      readyAt: now,
    },
  });
  logTurn("requeued_for_assignee", { turnId: created.id, fromTurnId: turnId, conversationId: t.conversationId });
  return created.id;
}

/** Teto de bolhas sem resposta juntadas num turno disparado fora do inbound. */
const UNANSWERED_INBOUND_LIMIT = 10;

function turnChannelOf(ch: { type?: string | null; provider?: string | null } | null | undefined): TurnChannel {
  if (ch?.provider === "BAILEYS_MD") return "baileys";
  if (ch?.type === "WEBCHAT") return "webchat";
  if (ch?.type === "INSTAGRAM" || ch?.type === "FACEBOOK") return "messaging";
  return "meta";
}

/**
 * Faz o responsável IA da conversa responder agora as mensagens do cliente
 * que ainda não tiveram resposta (as que chegaram depois da última saída
 * pública), sem esperar a próxima mensagem. Usa o mesmo caminho do inbound:
 * `appendToOpenTurn` (mesma janela de espera; bolha que já está no turno
 * aberto não entra de novo) + fast path + sweeper. Não abre turno quando
 * nada ficou sem resposta, quando um turno em execução já leva essas
 * mensagens ou quando o contato está fora da lista permitida para IA.
 * Devolve o id do turno; null quando não enfileirou.
 * `windowMinutes` deixa de fora o que é mais antigo que isso em relação à
 * mensagem mais nova (sem ele, só o teto de quantidade).
 */
export async function enqueueTurnForUnansweredInbound(
  conversationId: string,
  opts?: { windowMinutes?: number },
): Promise<string | null> {
  const conv = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { id: true, contactId: true, channelRef: { select: { type: true, provider: true } } },
  });
  if (!conv?.contactId) {
    logTurn("unanswered_skip_no_conversation", { conversationId });
    return null;
  }
  const contactId = conv.contactId;

  try {
    if (!(await isContactAllowedForAi(contactId))) {
      logTurn("unanswered_skip_allowlist", { conversationId, contactId });
      return null;
    }
  } catch (e) {
    log.error({ err: e }, "[ai-turn] phone allowlist check failed — blocking");
    return null;
  }

  const lastOut = await prisma.message.findFirst({
    where: { conversationId, direction: "out", isPrivate: false, messageType: { not: "note" } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const inbound = await prisma.message.findMany({
    where: {
      conversationId,
      direction: "in",
      authorType: "human",
      messageType: { not: "note" },
      ...(lastOut ? { createdAt: { gt: lastOut.createdAt } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: UNANSWERED_INBOUND_LIMIT,
    select: { id: true, createdAt: true },
  });
  const cutoff = opts?.windowMinutes
    ? (inbound[0]?.createdAt.getTime() ?? 0) - opts.windowMinutes * 60_000
    : null;
  const ids = inbound
    .filter((m) => cutoff === null || m.createdAt.getTime() >= cutoff)
    .map((m) => m.id)
    .reverse();
  if (ids.length === 0) {
    logTurn("unanswered_skip_none", { conversationId });
    return null;
  }

  // Turno já em execução com essas mensagens: a resposta vem dele.
  const processing = await prisma.conversationTurn.findMany({
    where: { conversationId, status: "PROCESSING" },
    select: { id: true, messageIds: true },
  });
  const inFlight = processing.find((t) => readMessageIds(t.messageIds).some((id) => ids.includes(id)));
  if (inFlight) {
    logTurn("unanswered_skip_in_flight", { conversationId, turnId: inFlight.id });
    return null;
  }

  let appended: AppendResult | null = null;
  for (const messageId of ids) {
    appended = await appendToOpenTurn({
      conversationId,
      contactId,
      messageId,
      userMessage: "",
      channel: turnChannelOf(conv.channelRef),
    });
    if (!appended) return null;
  }
  if (!appended) return null;

  logTurn("unanswered_enqueued", { conversationId, turnId: appended.turnId, messageCount: ids.length });
  armFastPath(appended.turnId, appended.dueAt);
  void import("@/services/ai/turn-sweeper")
    .then(({ startAiTurnSweeper }) => startAiTurnSweeper({ force: true }))
    .catch(() => {
      /* fast path + cron cobrem */
    });
  return appended.turnId;
}

/** Turno que esperou o anterior terminar: despacha agora. */
async function dispatchDeferredTurn(conversationId: string, finishedTurnId: string): Promise<void> {
  const ready = await prismaBase.conversationTurn.findMany({
    where: { conversationId, status: "READY" },
    orderBy: { createdAt: "asc" },
  });
  const next = ready.find((t) => t.id !== finishedTurnId);
  if (!next) return;
  // Chegou bolha depois do READY: a janela reinicia (o sweeper pega depois).
  await dispatchReadyTurn(next.id, next.organizationId);
}

/** Claim + execução do agente sobre o texto agregado. */
export async function dispatchReadyTurn(
  turnId: string,
  organizationId: string,
): Promise<boolean> {
  const turn = await claimTurn(turnId, organizationId);
  if (!turn) return false;
  await runTurn(turn);
  return true;
}

type RunnableTurn = {
  id: string;
  organizationId: string;
  conversationId: string;
  contactId: string | null;
  channel: string;
  aggregatedText: string | null;
  messageIds: Prisma.JsonValue;
  attempts: number;
  /** Momento do claim: o motor confere que ainda é o dono antes de cada envio. */
  claimedAt?: Date | null;
  claimedBy?: string | null;
};

/** Turnos que este processo está executando agora (para drenar no shutdown). */
const inFlightTurns = new Map<
  string,
  { promise: Promise<void>; conversationId: string; organizationId: string; claimedBy: string | null; attempts: number }
>();

/**
 * Executa `maybeReplyAsAIAgent` com o texto agregado. NÃO reescreve o
 * inbox-handler: só passa `userMessage` já concatenado + `turnId` para
 * rastreabilidade no `AIAgentRun`.
 */
export async function runTurn(turn: RunnableTurn): Promise<void> {
  const promise = runTurnInner(turn);
  inFlightTurns.set(turn.id, {
    promise,
    conversationId: turn.conversationId,
    organizationId: turn.organizationId,
    claimedBy: turn.claimedBy ?? null,
    attempts: turn.attempts,
  });
  try {
    await promise;
  } finally {
    inFlightTurns.delete(turn.id);
  }
}

/**
 * Shutdown do processo: espera os turnos em execução terminarem (até
 * `timeoutMs`) e devolve para READY os que não terminaram, para o próximo
 * processo retomar no primeiro tick em vez de esperar o teto de PROCESSING.
 * `attempts` sobe: na nova tentativa o motor confere se a anterior já tinha
 * respondido e não responde duas vezes.
 */
export async function drainInFlightTurns(
  timeoutMs: number,
): Promise<{ inFlight: number; released: number }> {
  clearFastPathTimers();
  const pending = [...inFlightTurns.values()].map((t) => t.promise);
  if (pending.length === 0) return { inFlight: 0, released: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(pending),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);

  let released = 0;
  for (const [turnId, t] of [...inFlightTurns.entries()]) {
    try {
      const ok = await requeueProcessingTurn({
        where: {
          id: turnId,
          organizationId: t.organizationId,
          ...(t.claimedBy ? { claimedBy: t.claimedBy } : {}),
        },
        conversationId: t.conversationId,
        data: {
          attempts: t.attempts + 1,
          lastError: "shutdown: processo encerrado no meio do turno",
        },
      });
      if (ok) released += 1;
    } catch (err) {
      log.error(
        { turnId, err: err instanceof Error ? err.message : String(err) },
        "[ai-turn] devolver turno no shutdown falhou",
      );
    }
  }
  logTurn("drained", { inFlight: pending.length, released });
  return { inFlight: pending.length, released };
}

async function runTurnInner(turn: RunnableTurn): Promise<void> {
  const startedAt = Date.now();
  const messageIds = readMessageIds(turn.messageIds);

  try {
    await withSystemContext(
      turn.organizationId,
      async () => {
        let text = (turn.aggregatedText ?? "").trim();
        if (!text) {
          // Turno sem texto materializado (mídia-only, ou promoção que
          // correu antes do content ser persistido). Cai no coletor
          // clássico em vez de desistir da mensagem do cliente.
          text = (
            await collectUnansweredInboundText(turn.conversationId)
          ).trim();
        }
        if (!text) {
          logTurn("empty_turn", {
            turnId: turn.id,
            conversationId: turn.conversationId,
          });
          await completeTurn(turn.id, turn.organizationId);
          return;
        }

        // Conversa transferida esperando na fila (sem responsável): o agente
        // que transferiu só manda o aviso de fila (ver o resolver).
        const simple = (await isSimpleEngineTurn(turn.conversationId))
          || !!(await queueOnlyV2Agent(turn.conversationId));
        if (simple) {
          const { processV2Turn } = await import("@/services/ai-v2/engine");
          await processV2Turn({
            conversationId: turn.conversationId,
            channel: turn.channel === "baileys" ? "baileys" : "meta",
            userMessage: text,
            messageType: await lastMessageType(turn.organizationId, messageIds),
            turnId: turn.id,
            organizationId: turn.organizationId,
            messageIds,
            // Nova tentativa depois de falha: o motor não responde de novo se a
            // anterior já respondeu. Posse: turno retomado pelo sweeper (passou
            // do teto) não pode continuar enviando em dois processos.
            attempt: turn.attempts,
            claimedAt: turn.claimedAt ?? null,
          });
        } else {
          // Conversa sem agente v2 (responsável mudou entre o enfileiramento
          // e a execução): não há quem responder.
          logTurn("no_v2_agent", { turnId: turn.id, conversationId: turn.conversationId });
          recordAiInboundSkip({
            organizationId: turn.organizationId,
            conversationId: turn.conversationId,
            reason: "no_v2_agent",
            detail: { turnId: turn.id },
          });
        }

        await completeTurn(turn.id, turn.organizationId);
        logTurn("completed", {
          turnId: turn.id,
          conversationId: turn.conversationId,
          messageCount: messageIds.length,
          durationMs: Date.now() - startedAt,
        });
      },
      { actor: { type: "AI", label: "Agente IA", sublabel: "turn-manager" } },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error({ turnId: turn.id, err: message }, "[ai-turn] runTurn falhou");
    await failOrRetryTurn(turn.id, turn.organizationId, message);
    // Falhou: o retry e o turno seguinte ficam com o sweeper.
    return;
  }
  void dispatchDeferredTurn(turn.conversationId, turn.id).catch((err) => {
    log.error(
      {
        conversationId: turn.conversationId,
        err: err instanceof Error ? err.message : String(err),
      },
      "[ai-turn] turno seguinte falhou",
    );
  });
}

/** PROCESSING → COMPLETED. */
export async function completeTurn(
  turnId: string,
  organizationId: string,
): Promise<void> {
  await prismaBase.conversationTurn.updateMany({
    where: { id: turnId, organizationId, status: "PROCESSING" },
    data: { status: "COMPLETED", completedAt: new Date(), openKey: null },
  });
}

/**
 * Erro no processamento: devolve para READY (nova tentativa) ou desiste
 * com FAILED depois de `AI_TURN_MAX_ATTEMPTS`. Sem o teto, um turno que
 * falha sempre ficaria em loop eterno no sweeper.
 */
export async function failOrRetryTurn(
  turnId: string,
  organizationId: string,
  error: string,
): Promise<"READY" | "FAILED" | "SKIPPED"> {
  const turn = await prismaBase.conversationTurn.findUnique({
    where: { id: turnId },
  });
  if (!turn || turn.status !== "PROCESSING") return "SKIPPED";

  const attempts = turn.attempts + 1;
  if (attempts >= turnMaxAttempts()) {
    const failedRes = await prismaBase.conversationTurn.updateMany({
      where: { id: turnId, organizationId, status: "PROCESSING" },
      data: {
        status: "FAILED",
        attempts,
        lastError: error.slice(0, 2000),
        completedAt: new Date(),
        openKey: null,
      },
    });
    logTurn("failed", { turnId, attempts, error });
    // Mensagens que este turno absorveu não ficam sem resposta (só existem se o gateway absorveu).
    if (failedRes.count === 1) await reviveAbsorbedTurns({ id: turnId, organizationId, conversationId: turn.conversationId });
    return "FAILED";
  }

  // Volta a ser um turno acumulando: se o cliente escrever de novo antes do
  // retry, a mensagem entra neste turno em vez de abrir outro (salvo se ele
  // já abriu um — ver `requeueProcessingTurn`).
  await requeueProcessingTurn({
    where: { id: turnId, organizationId },
    conversationId: turn.conversationId,
    data: { attempts, lastError: error.slice(0, 2000) },
  });
  logTurn("requeued", { turnId, attempts, error });
  return "READY";
}

// ── Cancelamento ────────────────────────────────────────────

/**
 * Equivalente de `cancelAiReplyDebounce` no mundo persistente: humano
 * respondeu, assignee mudou ou o burst halt disparou → o turno acumulando
 * não deve mais virar resposta da IA.
 *
 * Turno já em PROCESSING NÃO é abortado aqui (o LLM pode estar no ar); a
 * barreira desse caso continua sendo `assertAiStillAuthorized`, que checa
 * generation + assignee imediatamente antes do envio.
 */
export async function invalidateOpenTurns(
  conversationId: string,
  reason: string,
): Promise<number> {
  try {
    const res = await prismaBase.conversationTurn.updateMany({
      where: {
        conversationId,
        status: { in: [...TURN_ACCUMULATING_STATUSES] },
      },
      data: {
        status: "INVALIDATED",
        completedAt: new Date(),
        openKey: null,
        lastError: `invalidated: ${reason}`,
      },
    });
    if (res.count > 0) {
      logTurn("invalidated", { conversationId, reason, count: res.count });
    }
    return res.count;
  } catch (err) {
    log.error(
      { conversationId, reason, err: err instanceof Error ? err.message : String(err) },
      "[ai-turn] invalidateOpenTurns falhou",
    );
    return 0;
  }
}

/**
 * `invalidateOpenTurns` para várias conversas num comando (lotes de
 * reatribuição). Mesmo filtro e mesma gravação por linha.
 */
export async function invalidateOpenTurnsMany(
  conversationIds: string[],
  reason: string,
): Promise<number> {
  const ids = [...new Set(conversationIds)];
  if (ids.length === 0) return 0;
  try {
    const res = await prismaBase.conversationTurn.updateMany({
      where: {
        conversationId: { in: ids },
        status: { in: [...TURN_ACCUMULATING_STATUSES] },
      },
      data: {
        status: "INVALIDATED",
        completedAt: new Date(),
        openKey: null,
        lastError: `invalidated: ${reason}`,
      },
    });
    if (res.count > 0) {
      logTurn("invalidated", { conversationIds: ids.length, reason, count: res.count });
    }
    return res.count;
  } catch (err) {
    log.error(
      { conversations: ids.length, reason, err: err instanceof Error ? err.message : String(err) },
      "[ai-turn] invalidateOpenTurnsMany falhou",
    );
    return 0;
  }
}

/** Diagnóstico: turno acumulando da conversa (usado em teste e debug). */
export async function findOpenTurn(conversationId: string) {
  const orgId = getOrgIdOrNull();
  return prismaBase.conversationTurn.findFirst({
    where: {
      conversationId,
      ...(orgId ? { organizationId: orgId } : {}),
      status: { in: [...TURN_ACCUMULATING_STATUSES] },
    },
    orderBy: { createdAt: "desc" },
  });
}

// ── Absorção de turno mais novo (só o gateway chama) ────────────
//
// Mensagem que chega com um turno em voo abre um turno novo que espera o
// anterior terminar (`claimTurn`). Quem está em voo pode, antes de enviar,
// ABSORVER esse turno: ele vira INVALIDATED (estado existente, nunca roda) e
// as mensagens dele passam a pertencer ao turno em voo. Nada abaixo é chamado
// pelo fluxo existente do Turn Manager.

/** Marca gravada em `lastError` do turno absorvido: "absorbed_into:<id>;". */
export const TURN_ABSORBED_MARK = "absorbed_into:";

export type NewerTurnPeek = {
  /** Há turno mais novo da mesma conversa esperando (acumulando ou READY). */
  waiting: boolean;
  waitingTurnIds: string[];
  /** Este turno já absorveu outro (neste ou em tentativa anterior). */
  alreadyAbsorbed: boolean;
};

export type AbsorbResult =
  | { absorbed: true; absorbedTurnIds: string[]; messageIds: string[]; text: string }
  | { absorbed: false; reason: "none_waiting" | "already_absorbed" | "not_owner" | "lost_race" };

class AbsorbAbort extends Error {
  constructor(readonly reason: "none_waiting" | "already_absorbed" | "not_owner" | "lost_race") {
    super(reason);
  }
}

function absorbedMarkFor(turnId: string): string {
  return `${TURN_ABSORBED_MARK}${turnId};`;
}

/** Consulta sem efeito: há turno mais novo esperando para a conversa deste turno? */
export async function peekNewerWaitingTurn(args: {
  turnId: string;
  organizationId: string;
}): Promise<NewerTurnPeek> {
  const own = await prismaBase.conversationTurn.findUnique({ where: { id: args.turnId } });
  if (!own || own.organizationId !== args.organizationId) {
    return { waiting: false, waitingTurnIds: [], alreadyAbsorbed: false };
  }
  const [waiting, prior] = await Promise.all([
    prismaBase.conversationTurn.findMany({
      where: {
        organizationId: args.organizationId,
        conversationId: own.conversationId,
        status: { in: [...TURN_ACCUMULATING_STATUSES] },
        createdAt: { gte: own.createdAt },
      },
      orderBy: { createdAt: "asc" },
    }),
    prismaBase.conversationTurn.findFirst({
      where: {
        organizationId: args.organizationId,
        conversationId: own.conversationId,
        status: "INVALIDATED",
        lastError: { startsWith: absorbedMarkFor(args.turnId) },
      },
    }),
  ]);
  const ids = waiting.filter((t) => t.id !== args.turnId).map((t) => t.id);
  return { waiting: ids.length > 0, waitingTurnIds: ids, alreadyAbsorbed: !!prior };
}

/**
 * Absorve, numa transação, os turnos mais novos que esperam na conversa.
 * Garantias:
 *  - atômico: ou o turno esperando vira INVALIDATED E as mensagens entram no
 *    turno em voo, ou nada muda (rollback);
 *  - no máximo uma absorção por turno, inclusive entre tentativas (a marca
 *    fica no turno absorvido, que não some);
 *  - só o dono do claim absorve (`claimedAt`), e uma mensagem que chega no meio
 *    cai em turno novo (o append é guardado por status), nunca se perde.
 */
export async function absorbNewerTurn(args: {
  turnId: string;
  organizationId: string;
  /** Momento do claim recebido pelo engine; quem perdeu a posse não absorve. */
  claimedAt?: Date | null;
}): Promise<AbsorbResult> {
  try {
    return await prismaBase.$transaction(async (tx) => {
      const own = await tx.conversationTurn.findUnique({ where: { id: args.turnId } });
      if (
        !own ||
        own.organizationId !== args.organizationId ||
        own.status !== "PROCESSING" ||
        (args.claimedAt != null &&
          (own.claimedAt == null || own.claimedAt.getTime() !== new Date(args.claimedAt).getTime()))
      ) {
        throw new AbsorbAbort("not_owner");
      }
      const prior = await tx.conversationTurn.findFirst({
        where: {
          organizationId: args.organizationId,
          conversationId: own.conversationId,
          status: "INVALIDATED",
          lastError: { startsWith: absorbedMarkFor(args.turnId) },
        },
      });
      if (prior) throw new AbsorbAbort("already_absorbed");

      const waiting = (
        await tx.conversationTurn.findMany({
          where: {
            organizationId: args.organizationId,
            conversationId: own.conversationId,
            status: { in: [...TURN_ACCUMULATING_STATUSES] },
            createdAt: { gte: own.createdAt },
          },
          orderBy: { createdAt: "asc" },
        })
      ).filter((t) => t.id !== args.turnId);
      if (waiting.length === 0) throw new AbsorbAbort("none_waiting");

      const ownIds = readMessageIds(own.messageIds);
      const merged = [...ownIds];
      const absorbedTurnIds: string[] = [];
      for (const w of waiting) {
        // Vira INVALIDATED primeiro: segura a linha e faz o append concorrente
        // (guardado por status) falhar e abrir turno novo.
        const flipped = await tx.conversationTurn.updateMany({
          where: { id: w.id, status: { in: [...TURN_ACCUMULATING_STATUSES] } },
          data: {
            status: "INVALIDATED",
            completedAt: new Date(),
            openKey: null,
            lastError: absorbedMarkFor(args.turnId),
          },
        });
        if (flipped.count !== 1) throw new AbsorbAbort("lost_race");
        absorbedTurnIds.push(w.id);
        // Lê depois do flip: o conjunto de mensagens do turno absorvido já não muda.
        const fresh = await tx.conversationTurn.findUnique({ where: { id: w.id } });
        for (const id of readMessageIds(fresh?.messageIds ?? w.messageIds)) {
          if (!merged.includes(id)) merged.push(id);
        }
      }
      const added = merged.filter((id) => !ownIds.includes(id));
      const text = await buildAggregatedText(args.organizationId, added);
      const joinedText = [own.aggregatedText ?? "", text].filter((s) => s.trim()).join("\n");

      // Compare-and-set sobre as mensagens do turno em voo: duas absorções
      // concorrentes não passam as duas.
      const updated = await tx.conversationTurn.updateMany({
        where: {
          id: args.turnId,
          status: "PROCESSING",
          messageIds: { equals: own.messageIds as Prisma.InputJsonValue },
        },
        data: {
          messageIds: merged as unknown as Prisma.InputJsonValue,
          aggregatedText: joinedText,
        },
      });
      if (updated.count !== 1) throw new AbsorbAbort("lost_race");

      logTurn("absorbed", {
        turnId: args.turnId,
        conversationId: own.conversationId,
        absorbedTurnIds,
        addedMessages: added.length,
      });
      return { absorbed: true as const, absorbedTurnIds, messageIds: added, text };
    });
  } catch (err) {
    if (err instanceof AbsorbAbort) return { absorbed: false, reason: err.reason };
    throw err;
  }
}

/**
 * Turno que absorveu mensagens e falhou de vez (FAILED, ou descartado por idade): os turnos que ele absorveu voltam
 * a READY, com o próprio texto, e rodam normalmente. Sem isso as mensagens absorvidas ficavam sem resposta (o turno
 * novo só existia como INVALIDATED). Melhor esforço; sem turno absorvido não faz nada. Idempotente: guardado por status.
 */
export async function reviveAbsorbedTurns(turn: { id: string; organizationId: string; conversationId: string }): Promise<number> {
  try {
    const mark = absorbedMarkFor(turn.id);
    const rows = (
      await prismaBase.conversationTurn.findMany({
        where: { organizationId: turn.organizationId, conversationId: turn.conversationId, status: "INVALIDATED", lastError: { startsWith: mark } },
      })
    ).filter((r) => typeof r.lastError === "string" && r.lastError.startsWith(mark));
    let revived = 0;
    for (const r of rows) {
      if (isTurnExpired(r)) continue;
      const aggregatedText = await buildAggregatedText(r.organizationId, readMessageIds(r.messageIds));
      const res = await prismaBase.conversationTurn.updateMany({
        where: { id: r.id, status: "INVALIDATED", lastError: r.lastError },
        // `attempts >= 1`: o turno revivido é uma nova tentativa para o motor, e a regra existente (`arrivedBeforeLastReply`, "já respondido
        // numa tentativa anterior") barra a resposta em dobro quando o turno que absorveu já falou antes de cair.
        data: { status: "READY", readyAt: new Date(), completedAt: null, openKey: null, lastError: null, aggregatedText, claimedAt: null, claimedBy: null, attempts: Math.max(r.attempts ?? 0, 1) },
      });
      revived += res.count;
    }
    if (revived > 0) logTurn("absorbed_revived", { turnId: turn.id, conversationId: turn.conversationId, revived });
    return revived;
  } catch (err) {
    log.error({ turnId: turn.id, err: err instanceof Error ? err.message : String(err) }, "[ai-turn] reviver turnos absorvidos falhou");
    return 0;
  }
}
