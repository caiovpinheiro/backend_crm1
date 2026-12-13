/**
 * worker-whatsapp — inbox (texto + mídia Meta) e sweepers de sessão.
 * NÃO consome campaign-dispatch / campaign-send nem sobe o rodízio.
 * Blast CRM: APP_MODE=worker-campaigns → campaigns-worker.ts.
 */
import { Worker, type Job } from "bullmq";
import IORedis from "ioredis";

import { prisma } from "@/lib/prisma";
import { PROACTIVE_HOLD_EXPIRED_MESSAGE, runProactiveAwareJob } from "@/lib/proactive-send-queue";
import { withSystemContext } from "@/lib/webhook-context";
import {
  META_ATTACH_QUEUE_NAME,
  META_OUTBOUND_QUEUE_NAME,
  type MetaAttachPayload,
  type MetaOutboundPayload,
} from "@/lib/queue";
import { isOutboundGuardBlockedError, withOutboundGuardScope, type OutboundSender } from "@/lib/outbound-guard-scope";
import { processMetaAttach } from "@/jobs/whatsapp/meta-attach.job";
import { processMetaOutbound } from "@/jobs/whatsapp/meta-outbound.job";
import { startWhatsappOwnedSweepers } from "@/lib/sse-bus";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import { stopBackgroundTimers } from "@/lib/background-timers";
import { installGracefulShutdown } from "@/workers/graceful-shutdown";
import { noteMessageChange } from "@/lib/cache/message-versions";

const log = getLogger("worker.campaign");

function envPositiveInt(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : defaultValue;
}

function getRedisUrl(): string {
  const url = process.env.REDIS_URL;
  if (!url) throw new Error("REDIS_URL is required for worker-whatsapp");
  return url;
}

async function markInboxJobFailed(opts: {
  organizationId: string;
  conversationId: string;
  messageId: string;
  error: string;
}) {
  const updated = await prisma.message
    .updateMany({
      where: { id: opts.messageId, sendStatus: "pending" },
      data: { sendStatus: "failed", sendError: opts.error },
    })
    .catch(() => null);
  if (!updated || updated.count === 0) return;
  void noteMessageChange(opts.organizationId, opts.conversationId, "upd", opts.messageId);
  await prisma.conversation
    .update({
      where: { id: opts.conversationId },
      data: { hasError: true },
    })
    .catch(() => {});
  const { publishMessageStatus } = await import("@/lib/realtime-events");
  try {
    publishMessageStatus({
      organizationId: opts.organizationId,
      conversationId: opts.conversationId,
      messageId: opts.messageId,
      internalId: opts.messageId,
      status: "failed",
      error: opts.error,
    });
  } catch {
    /* best-effort */
  }
}

/**
 * Org dona da conversa (registro persistido) para a guarda do kill switch
 * (E0.1). Só é lida para job proativo ou legado, nunca para o humano novo.
 */
async function conversationOrganizationId(conversationId: string): Promise<string | null> {
  const conv = await prismaBase.conversation.findUnique({
    where: { id: conversationId },
    select: { organizationId: true },
  });
  return conv?.organizationId ?? null;
}

/** Autor carimbado no enfileiramento (ausente = humano, job anterior à trava). */
function withGuardSender<T>(
  data: { outboundSender?: OutboundSender; outboundOrigin?: string; organizationId: string },
  fn: () => Promise<T>,
): Promise<T> {
  return withOutboundGuardScope(
    { sender: data.outboundSender ?? "human", organizationId: data.organizationId, origin: data.outboundOrigin },
    fn,
  );
}

/**
 * Processadores das filas de envio Meta (exportados para os testes). Cada
 * tentativa do BullMQ (inclusive a retentativa) passa pela guarda do kill
 * switch antes do provedor: relê a chave e a validade da org dona da
 * conversa (E0.1).
 */
/** Motivo gravado na bolha não enviada por empresa suspensa (Etapa 2.1). */
const ORG_SUSPENDED_SEND_MESSAGE = "Empresa suspensa: mensagem não enviada.";

export async function metaAttachProcessor(job: Job<MetaAttachPayload>, token?: string): Promise<void> {
  await withSystemContext(job.data.organizationId, () =>
    runProactiveAwareJob(
      job,
      token,
      {
        queue: "meta-attach",
        payload: job.data,
        resolveOrganizationId: () => conversationOrganizationId(job.data.conversationId),
        // Retido além da validade: a bolha fica como não enviada, com o motivo.
        onExpired: () =>
          markInboxJobFailed({
            organizationId: job.data.organizationId,
            conversationId: job.data.conversationId,
            messageId: job.data.messageId,
            error: PROACTIVE_HOLD_EXPIRED_MESSAGE,
          }),
        onOrgSuspended: () =>
          markInboxJobFailed({
            organizationId: job.data.organizationId,
            conversationId: job.data.conversationId,
            messageId: job.data.messageId,
            error: ORG_SUSPENDED_SEND_MESSAGE,
          }),
      },
      () => withGuardSender(job.data, () => processMetaAttach(job.data)),
    ),
  );
}

export async function metaOutboundProcessor(job: Job<MetaOutboundPayload>, token?: string): Promise<void> {
  await withSystemContext(job.data.organizationId, () =>
    runProactiveAwareJob(
      job,
      token,
      {
        queue: "meta-outbound",
        payload: job.data,
        resolveOrganizationId: () => conversationOrganizationId(job.data.conversationId),
        // Retido além da validade: a bolha fica como não enviada, com o motivo.
        onExpired: () =>
          markInboxJobFailed({
            organizationId: job.data.organizationId,
            conversationId: job.data.conversationId,
            messageId: job.data.messageId,
            error: PROACTIVE_HOLD_EXPIRED_MESSAGE,
          }),
        onOrgSuspended: () =>
          markInboxJobFailed({
            organizationId: job.data.organizationId,
            conversationId: job.data.conversationId,
            messageId: job.data.messageId,
            error: ORG_SUSPENDED_SEND_MESSAGE,
          }),
      },
      () => withGuardSender(job.data, () => processMetaOutbound(job.data)),
    ),
  );
}

export function startCampaignWorkers() {
  const redisUrl = getRedisUrl();
  const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });

  const attachConcurrency = envPositiveInt("META_ATTACH_CONCURRENCY", 2);
  const attachWorker = new Worker<MetaAttachPayload>(
    META_ATTACH_QUEUE_NAME,
    metaAttachProcessor,
    { connection, concurrency: attachConcurrency },
  );
  attachWorker.on("failed", (job, err) => {
    log.error(
      {
        jobId: job?.id,
        attemptsMade: job?.attemptsMade,
        err: err instanceof Error ? err.message : err,
      },
      "[meta-attach] job falhou",
    );
    if (!job?.data) return;
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < attempts && !isOutboundGuardBlockedError(err)) return;
    const error =
      err instanceof Error ? err.message : "Falha no envio de mídia";
    void withSystemContext(job.data.organizationId, () =>
      markInboxJobFailed({
        organizationId: job.data.organizationId,
        conversationId: job.data.conversationId,
        messageId: job.data.messageId,
        error,
      }),
    );
  });
  attachWorker.on("completed", (job) => {
    log.info({ jobId: job.id }, "[meta-attach] job concluído");
  });

  const outboundConcurrency = envPositiveInt("META_OUTBOUND_CONCURRENCY", 4);
  const outboundWorker = new Worker<MetaOutboundPayload>(
    META_OUTBOUND_QUEUE_NAME,
    metaOutboundProcessor,
    { connection: connection.duplicate(), concurrency: outboundConcurrency },
  );
  outboundWorker.on("failed", (job, err) => {
    log.error(
      {
        jobId: job?.id,
        attemptsMade: job?.attemptsMade,
        err: err instanceof Error ? err.message : err,
      },
      "[meta-outbound] job falhou",
    );
    if (!job?.data) return;
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < attempts && !isOutboundGuardBlockedError(err)) return;
    const error =
      err instanceof Error ? err.message : "Falha no envio de texto";
    void withSystemContext(job.data.organizationId, () =>
      markInboxJobFailed({
        organizationId: job.data.organizationId,
        conversationId: job.data.conversationId,
        messageId: job.data.messageId,
        error,
      }),
    );
  });
  outboundWorker.on("completed", (job) => {
    log.info({ jobId: job.id }, "[meta-outbound] job concluído");
  });

  log.info({ attachConcurrency, outboundConcurrency }, "[campaign-worker] inbox Meta started");

  startWhatsappOwnedSweepers();
  log.info("[campaign-worker] sweepers sessão/stale/presença/agendadas/IA/push iniciados");

  return { attachWorker, outboundWorker };
}

if (require.main === module) {
  const { attachWorker, outboundWorker } = startCampaignWorkers();
  installGracefulShutdown({
    name: "worker-whatsapp",
    log,
    steps: [
      // Sweepers (presença, agendadas, IA, push, outbox): nenhum ciclo novo.
      { name: "sweepers", run: () => stopBackgroundTimers() },
      {
        // close() espera o envio em andamento — sem isso o job vira stalled
        // e outro worker reenvia a mensagem na Meta.
        name: "workers",
        run: () => Promise.all([attachWorker.close(), outboundWorker.close()]),
      },
      { name: "prisma", run: () => prismaBase.$disconnect() },
    ],
  });
}
