import { Queue, type JobsOptions } from "bullmq";
import IORedis from "ioredis";

import { resolveAutomationExecution } from "@/lib/background-mode";
import { debugInfo } from "@/lib/debug-log";
import { getLogger } from "@/lib/logger";
import { outboundOriginMark, outboundSenderMark, type OutboundSender } from "@/lib/outbound-guard-scope";
import { PROACTIVE_GUARD_VERSION, proactivePayloadMark, type ProactivePayloadMark } from "@/lib/proactive-send-guard";

const log = getLogger("queue");

export const AUTOMATION_JOBS_QUEUE_NAME = "automation-jobs" as const;
export const BAILEYS_OUTBOUND_QUEUE_NAME = "baileys-outbound" as const;
export const BAILEYS_CONTROL_QUEUE_NAME = "baileys-control" as const;
export const CAMPAIGN_DISPATCH_QUEUE_NAME = "campaign-dispatch" as const;
export const CAMPAIGN_SEND_QUEUE_NAME = "campaign-send" as const;
/**
 * Fila de processamento de webhooks Meta (WhatsApp Cloud API).
 * A API valida assinatura + persiste `MetaWebhookEvent` + enfileira;
 * o `worker-meta-webhook` consome e executa o handler pesado fora do
 * processo HTTP do inbox (evita storm de status de campanha na API).
 */
export const META_WEBHOOK_QUEUE_NAME = "meta-webhook-events" as const;
/**
 * Upload Graph + sendMediaById de anexo do inbox (áudio/imagem/vídeo/doc).
 * Áudio ainda remuxa WebM/Opus → Ogg/Opus no worker. A API
 * (`APP_MODE=api`) só persiste o arquivo original e cria a mensagem
 * `pending`; o `worker-whatsapp` (campaign-worker) consome.
 */
export const META_ATTACH_QUEUE_NAME = "meta-attach" as const;
/**
 * Texto/template Meta do inbox (Graph sendText / sendTemplate). A API
 * persiste a mensagem `pending` e enfileira; o `worker-whatsapp` consome.
 * Fallback síncrono se Redis estiver down (mesmo padrão de meta-attach).
 */
export const META_OUTBOUND_QUEUE_NAME = "meta-outbound" as const;
/**
 * Fila de operações em massa sobre Deals (bulk update de custom fields,
 * bulk move de stage). Foi nomeada `leads-bulk` (não `deals-bulk`) por
 * convenção de produto — no falar do usuário do CRM "lead" e "deal" se
 * misturam — mas o escopo atual é estritamente Deals/cards do funil.
 *
 * Worker que consome: `src/workers/leads-worker.ts`.
 */
export const LEADS_BULK_QUEUE_NAME = "leads-bulk" as const;

/**
 * Fila de ETL de importação (arquivos CSV/XLSX). O produtor (rota
 * /api/contacts/import) salva o arquivo no bucket `imports` do storage
 * compartilhado e enfileira o job; o `etl-worker` lê o arquivo via
 * `readStoredFile` e processa linha a linha, atualizando o `BulkOperation`.
 */
export const IMPORT_ETL_QUEUE_NAME = "import-etl" as const;

/** Nomes de job da fila `import-etl`. */
export const IMPORT_ETL_JOB_NAMES = {
  contactImport: "contact-import",
  dealImport: "deal-import",
  academicImport: "academic-import",
  companyImport: "company-import",
} as const;
export type ImportEtlJobName =
  (typeof IMPORT_ETL_JOB_NAMES)[keyof typeof IMPORT_ETL_JOB_NAMES];

const AUTOMATION_JOB_NAME = "run" as const;

/** Nomes de job da fila `leads-bulk`. */
export const LEADS_BULK_JOB_NAMES = {
  bulkUpdateFields: "bulk-update-fields",
  bulkMoveStage: "bulk-move-stage",
  bulkChangeOwner: "bulk-change-owner",
  bulkMarkStatus: "bulk-mark-status",
  bulkResolveConversations: "bulk-resolve-conversations",
  bulkAssignConversations: "bulk-assign-conversations",
} as const;
export type LeadsBulkJobName =
  (typeof LEADS_BULK_JOB_NAMES)[keyof typeof LEADS_BULK_JOB_NAMES];

export type AutomationJobContext = {
  contactId?: string;
  dealId?: string;
  event: string;
  data?: unknown;
  /**
   * Profundidade de encadeamento (anti-loop). 0 = disparo de origem
   * (kanban, rota, botão, IA). Cada vez que uma automação, ao rodar,
   * dispara outro gatilho como efeito (ex.: passo "mover etapa" →
   * stage_changed), o novo job herda `depth+1`. `notifyDealStageChanged`
   * corta o encadeamento acima de um teto pra evitar loops A→B→A.
   */
  depth?: number;
};

export type AutomationJobPayload = {
  automationId: string;
  context: AutomationJobContext;
  /** Tentativas já feitas no BullMQ (0 = primeira). Usado pra não reenviar WhatsApp no retry. */
  attemptsMade?: number;
  /**
   * Tenant do job. Opcional no produtor: o admission control de justiça
   * (`lib/automation-fairness.ts`) resolve e carimba via lookup cacheado por
   * automationId quando ausente. O worker usa para liberar o slot da org.
   */
  organizationId?: string;
};

export type BaileysOutboundPayload = {
  channelId: string;
  to: string;
  content: string;
  mediaUrl?: string;
  replyTo?: string;
  messageType: string;
  conversationId?: string;
  /** Ausente no envio para grupo (não cria conversa de inbox). */
  messageId?: string;
  /** MIME original (áudio: remux no outbound-consumer). */
  mime?: string;
  originalName?: string;
  /** Mensagem de grupo do CRM: o worker grava nela o id que o WhatsApp devolver. */
  groupMessageId?: string;
  /** Resposta citada em grupo (o WhatsApp mostra o quadro com a mensagem original). */
  quoted?: BaileysQuotedRef;
  /** messageType "reaction": reagir (emoji vazio remove) à mensagem `key`. */
  reaction?: { emoji: string; key: BaileysQuotedRef };
  /**
   * Envio proativo (kill switch E0.1): carimbado pelo enfileiramento quando
   * roda num escopo proativo. O consumidor relê a chave antes do provedor.
   * Ausente = reativo/humano (ou job anterior a este campo).
   */
  proactive?: ProactivePayloadMark;
  /**
   * Versão do enfileiramento com kill switch (E0.1). Todo job novo leva 1.
   * Ausente = job de produtor anterior ao deploy (não sabe a origem): o
   * consumidor só conta, para medir a drenagem da transição.
   */
  guardVersion?: number;
  /** Quando o job foi retido pela 1ª vez pelo kill switch (epoch ms). */
  proactiveHeldSince?: number;
  /**
   * Autor do envio para a trava de última milha (humano fica fora dela).
   * Ausente = job anterior a este campo: tratado como humano (isento).
   */
  outboundSender?: OutboundSender;
  /**
   * Origem real do envio para a trava de última milha (ai, campaign...). O
   * consumidor perde o contexto de ator; sem este carimbo ele veria
   * "unknown"/"system". Ausente: job anterior ao deploy também não tem
   * `outboundSender`, vira "human" no consumidor e sai da trava antes de olhar
   * a origem (isento). "unknown" (forte) só vale para sender não humano sem origem.
   */
  outboundOrigin?: string;
};

/** Mensagem do WhatsApp a citar/reagir: id + quem mandou (grupo exige participant). */
export type BaileysQuotedRef = {
  id: string;
  fromMe: boolean;
  participant?: string | null;
  /** Texto curto para o quadro da citação. */
  text?: string;
};

export type BaileysControlPayload = {
  channelId: string;
  action: "connect" | "disconnect" | "logout" | "sync-groups";
};

export type CampaignDispatchPayload = {
  campaignId: string;
  // Cursor keyset (contact.id) da última fatia processada. Ausente = primeira
  // fatia. Permite ao dispatch fatiar a campanha e se re-enfileirar, cedendo o
  // slot para outras campanhas intercalarem em vez de enfileirar tudo de uma vez.
  cursor?: string;
};

export type CampaignSendPayload = {
  campaignId: string;
  recipientId: string;
  contactId: string;
  contactPhone: string;
  contactBsuid?: string;
  /** ISO do último inbound do contato no canal da campanha, lido no claim do
   * rodízio (prefetch da janela 24h). Ausente/null no caminho FIFO ou sem
   * inbound no claim — o check de janela então consulta ao vivo. */
  lastInboundAt?: string | null;
};

export type MetaWebhookJobPayload = {
  /** ID do registro MetaWebhookEvent (fonte da verdade do payload). */
  metaWebhookEventId: string;
  /** Tenant — evita query extra no worker antes de withSystemContext. */
  organizationId: string;
};

export type MetaAttachKind = "audio" | "image" | "video" | "document";

/** Job de upload Graph + envio Meta de anexo do inbox. */
export type MetaAttachPayload = {
  conversationId: string;
  /** Message.id persistido pela API (anexo = mensagem com mediaUrl). */
  messageId: string;
  organizationId: string;
  /** Nome original do arquivo (extensão / fallback de documento). */
  originalName: string;
  mime: string;
  caption: string;
  /** Ausente em jobs antigos de áudio — inferido do mime. */
  kind?: MetaAttachKind;
  /**
   * Id do arquivo já enviado à Meta por quem enfileirou (a API, onde o
   * arquivo existe). Com ele o worker envia pelo id e não precisa ler o
   * arquivo — que, sem volume compartilhado, ele não tem. Nunca para áudio
   * (a conversão é no worker).
   */
  mediaId?: string;
  /**
   * Áudio que só serve como mensagem de voz: se a conversão não chegar a
   * Ogg/Opus de voz, o envio falha em vez de sair como arquivo ou documento.
   */
  voiceOnly?: boolean;
  /** Padroniza o volume na conversão para nota de voz (voz gerada). */
  normalizeLoudness?: boolean;
  /**
   * Resposta de voz do agente: se o cliente escreveu (além de cortesia) depois
   * deste instante (ISO), o job não chama a Meta e marca `cancelled:superseded`.
   */
  supersedeAfter?: string;
  /**
   * Envio proativo (kill switch E0.1): carimbado pelo enfileiramento quando
   * roda num escopo proativo. O consumidor relê a chave antes do provedor.
   * Ausente = reativo/humano (ou job anterior a este campo).
   */
  proactive?: ProactivePayloadMark;
  /**
   * Versão do enfileiramento com kill switch (E0.1). Todo job novo leva 1.
   * Ausente = job de produtor anterior ao deploy (não sabe a origem): o
   * consumidor só conta, para medir a drenagem da transição.
   */
  guardVersion?: number;
  /** Quando o job foi retido pela 1ª vez pelo kill switch (epoch ms). */
  proactiveHeldSince?: number;
  /**
   * Autor do envio para a trava de última milha (humano fica fora dela).
   * Ausente = job anterior a este campo: tratado como humano (isento).
   */
  outboundSender?: OutboundSender;
  /**
   * Origem real do envio para a trava de última milha (ai, campaign...). O
   * consumidor perde o contexto de ator; sem este carimbo ele veria
   * "unknown"/"system". Ausente: job anterior ao deploy também não tem
   * `outboundSender`, vira "human" no consumidor e sai da trava antes de olhar
   * a origem (isento). "unknown" (forte) só vale para sender não humano sem origem.
   */
  outboundOrigin?: string;
};

/** Campos extras quando o job envia template Meta (mesma fila `meta-outbound`). */
export type MetaOutboundTemplate = {
  templateName: string;
  languageCode: string;
  components?: unknown[] | null;
  flowToken?: string | null;
  flowActionData?: Record<string, unknown> | null;
  templateGraphId?: string | null;
  /** `false` = sem botão FLOW (pula enrich Graph). `null` = desconhecido. */
  knownHasFlowButton?: boolean | null;
  templateConfigId?: string | null;
  actorId?: string | null;
};

/** Job de envio Meta do inbox (Graph sendText ou sendTemplate). */
export type MetaOutboundPayload = {
  conversationId: string;
  messageId: string;
  organizationId: string;
  contactId: string;
  content: string;
  channelId?: string | null;
  replyContextWamid?: string | null;
  waJid?: string | null;
  senderName?: string | null;
  /** Ausente = texto (jobs antigos). */
  kind?: "text" | "template";
  template?: MetaOutboundTemplate | null;
  /**
   * Envio proativo (kill switch E0.1): carimbado pelo enfileiramento quando
   * roda num escopo proativo. O consumidor relê a chave antes do provedor.
   * Ausente = reativo/humano (ou job anterior a este campo).
   */
  proactive?: ProactivePayloadMark;
  /**
   * Versão do enfileiramento com kill switch (E0.1). Todo job novo leva 1.
   * Ausente = job de produtor anterior ao deploy (não sabe a origem): o
   * consumidor só conta, para medir a drenagem da transição.
   */
  guardVersion?: number;
  /** Quando o job foi retido pela 1ª vez pelo kill switch (epoch ms). */
  proactiveHeldSince?: number;
  /**
   * Autor do envio para a trava de última milha (humano fica fora dela).
   * Ausente = job anterior a este campo: tratado como humano (isento).
   */
  outboundSender?: OutboundSender;
  /**
   * Origem real do envio para a trava de última milha (ai, campaign...). O
   * consumidor perde o contexto de ator; sem este carimbo ele veria
   * "unknown"/"system". Ausente: job anterior ao deploy também não tem
   * `outboundSender`, vira "human" no consumidor e sai da trava antes de olhar
   * a origem (isento). "unknown" (forte) só vale para sender não humano sem origem.
   */
  outboundOrigin?: string;
};

export function isMetaOutboundTemplate(
  payload: MetaOutboundPayload,
): boolean {
  return payload.kind === "template" && !!payload.template?.templateName;
}

// ── Leads bulk payloads ──────────────────────────────────
//
// Todos os jobs da fila `leads-bulk` referenciam um `BulkOperation` no
// Postgres pelo `operationId`. O Postgres é a fonte da verdade do progresso;
// o payload do BullMQ carrega apenas o que o handler precisa para processar
// (organizationId para multi-tenant, IDs dos deals, parâmetros da ação).
//
// A duplicação `organizationId` (também presente no BulkOperation) é
// proposital: evita uma query extra no worker antes de chamar
// `withSystemContext`, e funciona como defesa em profundidade caso o
// registro do BulkOperation desapareça (cascade delete da Organization).

type LeadsBulkBasePayload = {
  /** ID do registro `BulkOperation` que rastreia esse job no Postgres. */
  operationId: string;
  /** Tenant — também usado pelo worker para `withSystemContext`. */
  organizationId: string;
  /** User que iniciou a operação (audit). Null = origem sistema/automação. */
  initiatedByUserId: string | null;
};

/** Par (customFieldId, value) aplicado via upsert. */
export type BulkFieldValue = { fieldId: string; value: string };

/**
 * Campos NATIVOS do Deal a sobrescrever em massa. Apenas chaves presentes
 * são aplicadas (skip-empty já resolvido no produtor/rota). `value` é string
 * numérica (Decimal); `expectedClose` é ISO date ou null para limpar.
 */
export type BulkDealNativePatch = {
  title?: string;
  value?: string;
  expectedClose?: string | null;
};

/**
 * Campos NATIVOS do Contato vinculado a sobrescrever em massa. Aplicados ao
 * `contactId` de cada deal (contatos compartilhados recebem o mesmo valor —
 * idempotente). Nenhum desses é `@unique` no schema atual, então bulk-set do
 * mesmo valor não viola constraint.
 */
export type BulkContactNativePatch = {
  name?: string;
  email?: string;
  phone?: string;
  source?: string;
};

export type BulkUpdateFieldsPayload = LeadsBulkBasePayload & {
  /** IDs dos deals a atualizar (validados como pertencentes à org no handler). */
  dealIds: string[];
  /** Custom fields de DEAL a aplicar via upsert em cada deal (compat histórico). */
  updates: BulkFieldValue[];
  /** Custom fields de CONTATO a aplicar no contato vinculado de cada deal. */
  contactCustom?: BulkFieldValue[];
  /** Campos nativos do Deal a sobrescrever (opcional). */
  dealNative?: BulkDealNativePatch;
  /** Campos nativos do Contato vinculado a sobrescrever (opcional). */
  contactNative?: BulkContactNativePatch;
  /** Tags a adicionar no Deal (idempotente). IDs já resolvidos/criados na rota. */
  tagIds?: string[];
};

export type BulkMoveStagePayload = LeadsBulkBasePayload & {
  /** IDs dos deals a mover. */
  dealIds: string[];
  /** Stage de destino (validada no handler como pertencente à org). */
  targetStageId: string;
  /** Motivo da perda — usado quando o destino é o estágio Perdido. */
  lostReason?: string | null;
};

/** Troca de responsável em massa (ação `change_owner` do board). */
export type BulkChangeOwnerPayload = LeadsBulkBasePayload & {
  dealIds: string[];
  /** `null` remove o responsável. */
  ownerId: string | null;
};

/** Ganho/Perdido em massa (ações `mark_won` / `mark_lost` do board). */
export type BulkMarkStatusPayload = LeadsBulkBasePayload & {
  dealIds: string[];
  status: "WON" | "LOST";
  /** Motivo da perda — já validado na rota contra o catálogo do funil. */
  lostReason?: string | null;
};

/**
 * Encerramento (resolve) em massa de conversas do inbox.
 *
 * A rota `POST /api/conversations/bulk` já aplicou o filtro de visibilidade,
 * validou a tabulação (mesma folha das automações / encerramento individual)
 * e leu as org settings — o handler recebe ids efetivos + flags saneadas.
 * Com folha no request, todas as selecionadas entram (a tabulação vale
 * para o lote). Sem folha, conversas que ainda exigem tabulação ficam em
 * `skipped` na resposta da rota (não entram neste payload), salvo ADMIN.
 */
export type BulkResolveConversationsPayload = LeadsBulkBasePayload & {
  /** IDs das conversas a encerrar (já filtradas por visibilidade + tabulação). */
  conversationIds: string[];
  /** Manter atendente vinculado ao encerrar (org setting `conversation.keepAgentOnEnd`). */
  keepAgent: boolean;
  /** Manter departamento vinculado ao encerrar (`conversation.keepDepartmentOnEnd`). */
  keepDepartment: boolean;
  /**
   * Folha escolhida no modal de tabulação (mesmo id de
   * `tabulate_conversation` / encerramento individual).
   */
  tabulationId?: string | null;
  tabulationDepartmentId?: string | null;
  tabulationName?: string | null;
  tabulationNumber?: number | null;
  tabulationAncestorIds?: string[];
  /** ADMIN / super-admin: não dispara `conversation_tabulated`. */
  skipAutomations?: boolean;
};

export type BulkAssignConversationsPayload = LeadsBulkBasePayload & {
  conversationIds: string[];
  /** null = remover responsável. */
  assignedToId: string | null;
  actorRole: "ADMIN" | "MANAGER" | "MEMBER";
  canReassignOthers: boolean;
  canTransfer: boolean;
  /** "Manter dono do negócio" escolhido no lote; ausente = departamento. */
  keepDealOwner?: boolean | null;
};

export type LeadsBulkPayload =
  | BulkUpdateFieldsPayload
  | BulkMoveStagePayload
  | BulkChangeOwnerPayload
  | BulkMarkStatusPayload
  | BulkResolveConversationsPayload
  | BulkAssignConversationsPayload;

// ── Import ETL payloads ──────────────────────────────────
//
// Mesma convenção dos leads-bulk: o `BulkOperation` no Postgres é a fonte da
// verdade do progresso; o payload carrega apenas a referência ao arquivo no
// storage (bucket + fileName) e os parâmetros de parsing/upsert.

export type ContactImportPayload = {
  /** ID do `BulkOperation` que rastreia este job. */
  operationId: string;
  /** Tenant — usado para `withSystemContext` e para resolver o storage path. */
  organizationId: string;
  /** User que iniciou a importação (audit). */
  initiatedByUserId: string | null;
  /** Nome do arquivo salvo no bucket `imports`. */
  fileName: string;
  /** Nome original (para detectar CSV vs XLSX pela extensão). */
  originalName: string;
  /** Delimitador forçado (CSV). Se ausente, é detectado. */
  delimiter?: "," | ";" | "\t";
  /** Atualizar contatos existentes (default true). */
  updateExisting: boolean;
  /**
   * Modo de importação escolhido no wizard (apenas deals por ora):
   *   - `"create"`  → só cria; linhas que casam com um deal existente são skipped.
   *   - `"update"`  → só atualiza; linhas sem match são skipped (NÃO cria).
   *   - `"upsert"`  → cria e atualiza (comportamento histórico).
   * Ausente = fallback derivado de `updateExisting` (compat com clientes antigos).
   * Sync com `ImportMode` em `@/lib/import-helpers`.
   */
  importMode?: "create" | "update" | "upsert";
  /** Tag opcional a aplicar em todos os contatos importados. */
  tagName?: string;
  /**
   * Fatia do import (justiça entre tenants): linha inicial (0-based, sem o
   * cabeçalho) que este sub-job processa. Ausente = primeira fatia. Cada fatia
   * re-enfileira a próxima no FIM da fila, cedendo o slot à próxima org — sem
   * isso um import grande monopoliza o worker por minutos.
   */
  offset?: number;
};

/**
 * Payload do import de NEGÓCIOS (job `deal-import` da fila `import-etl`).
 * Mesma forma do ContactImportPayload — reutilizado para não duplicar o
 * shape (arquivo no storage/base64 + flags de parsing/upsert + tag opcional).
 */
export type DealImportPayload = ContactImportPayload;

const redisUrl = process.env.REDIS_URL;

const globalForQueue = globalThis as unknown as {
  automationQueueRedis?: IORedis;
  automationQueue?: Queue<AutomationJobPayload>;
  baileysOutboundQueue?: Queue<BaileysOutboundPayload>;
  baileysControlQueue?: Queue<BaileysControlPayload>;
  campaignDispatchQueue?: Queue<CampaignDispatchPayload>;
  campaignSendQueue?: Queue<CampaignSendPayload>;
  leadsBulkQueue?: Queue<LeadsBulkPayload>;
  importEtlQueue?: Queue<ContactImportPayload>;
  metaWebhookQueue?: Queue<MetaWebhookJobPayload>;
  metaAttachQueue?: Queue<MetaAttachPayload>;
  metaOutboundQueue?: Queue<MetaOutboundPayload>;
};

function getQueueRedis(): IORedis | null {
  if (!redisUrl) return null;
  if (!globalForQueue.automationQueueRedis) {
    globalForQueue.automationQueueRedis = new IORedis(redisUrl, {
      maxRetriesPerRequest: null,
    });
  }
  return globalForQueue.automationQueueRedis;
}

function getQueue(): Queue<AutomationJobPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.automationQueue) {
    globalForQueue.automationQueue = new Queue<AutomationJobPayload>(AUTOMATION_JOBS_QUEUE_NAME, {
      connection: redis,
    });
  }
  return globalForQueue.automationQueue;
}

/**
 * Enqueue direto no BullMQ com as opções padrão de automação. Usado pelo
 * admission control de justiça (`lib/automation-fairness.ts`) — o `jobId`
 * determinístico do envelope permite re-add idempotente após crash no pump
 * (BullMQ deduplica por jobId, mesmo padrão do `enqueueMetaWebhookEvent`).
 */
export async function addAutomationJobNow(
  payload: AutomationJobPayload,
  jobId?: string,
) {
  const queue = getQueue();
  if (!queue) {
    throw new Error(
      `[queue] fila ${AUTOMATION_JOBS_QUEUE_NAME} indisponível (Redis) — automationId=${payload.automationId}`,
    );
  }
  const attempts = readPositiveInt(process.env.AUTOMATION_MAX_ATTEMPTS, 3);
  const backoffDelay = readPositiveInt(process.env.AUTOMATION_BACKOFF_DELAY, 3000);
  return queue.add(AUTOMATION_JOB_NAME, payload, {
    removeOnComplete: true,
    removeOnFail: { count: 1000 },
    attempts,
    backoff: { type: "exponential", delay: backoffDelay },
    ...(jobId ? { jobId } : {}),
  });
}

/** Fila de automações no processo corrente — usada pelo sweeper do worker. */
export function getAutomationQueue(): Queue<AutomationJobPayload> | null {
  return getQueue();
}

/**
 * `external` (enfileira) ou `inline` (executa aqui). Sem a variável, a API
 * em produção enfileira — ver `resolveAutomationExecution` (B5).
 */
function readAutomationWorkerMode(): "external" | "inline" {
  return resolveAutomationExecution().mode;
}

function readAppMode(): string {
  return (process.env.APP_MODE ?? "api").trim().toLowerCase() || "api";
}

export async function enqueueAutomationJob(payload: AutomationJobPayload) {
  const workerMode = readAutomationWorkerMode();
  debugInfo(`[queue] enqueueAutomationJob — automationId=${payload.automationId} workerMode=${workerMode || "(não definido)"} contactId=${payload.context.contactId ?? "—"} event=${payload.context.event} appMode=${readAppMode()}`);

  if (workerMode === "external") {
    const queue = getQueue();
    if (!queue) {
      // Redis down: mesmo padrão de meta-outbound — fallback sync pra
      // não perder o disparo. Com Redis no ar a API só enfileira.
      log.warn(
        { automationId: payload.automationId },
        "[queue] AUTOMATION_WORKER_MODE=external mas Redis/fila indisponível — fallback inline",
      );
      await executeAutomationDirect(payload);
      return null;
    }

    // Justiça por org (default ligado; AUTOMATION_FAIRNESS=0 = rollback pro
    // FIFO global): admission control com backlog por org no Redis — ver
    // lib/automation-fairness.ts. Fallbacks preservam o comportamento
    // histórico: org não resolvida ou Redis do backlog fora → enqueue direto.
    const { isAutomationFairnessEnabled, enqueueAutomationJobFair } =
      await import("@/lib/automation-fairness");
    if (isAutomationFairnessEnabled()) {
      const fair = await enqueueAutomationJobFair(payload, (p, jobId) =>
        addAutomationJobNow(p, jobId),
      );
      if (fair === "fair") return null;
      if (fair === "unavailable") {
        const err = new Error(
          `[queue] Redis do admission control indisponível — não enfileirando automação ${payload.automationId}`,
        );
        log.error(
          { automationId: payload.automationId },
          "[queue] Redis do admission control indisponível — não enfileirando automação",
        );
        throw err;
      }
      // "fallback" → segue pro enqueue direto abaixo.
    }

    log.info({ automationId: payload.automationId }, "[queue] Enfileirando automação no BullMQ");
    return addAutomationJobNow(payload);
  }

  debugInfo(`[queue] Executando automação ${payload.automationId} inline (sem worker externo)...`);
  const startMs = Date.now();
  try {
    await executeAutomationDirect(payload);
    debugInfo(`[queue] Automação ${payload.automationId} executada inline OK (${Date.now() - startMs}ms)`);
  } catch (err) {
    log.error(
      { automationId: payload.automationId, elapsedMs: Date.now() - startMs, err },
      "[queue] ✗ Automação FALHOU inline",
    );
  }
  return null;
}

async function executeAutomationDirect(payload: AutomationJobPayload) {
  // fireTrigger na API (APP_MODE=api) + worker externo: Graph/template
  // não pode rodar neste processo. Reenfileira se a fila estiver de pé.
  if (readAutomationWorkerMode() === "external" && readAppMode() === "api") {
    const queue = getQueue();
    if (queue) {
      log.warn(
        { automationId: payload.automationId },
        "[queue] executeAutomationDirect bloqueado na API — reenfileirando",
      );
      return addAutomationJobNow(payload);
    }
  }
  const { runAutomationInline } = await import("@/services/automation-executor");
  await runAutomationInline(payload);
}

// ── Baileys queues ──────────────────────────────────────

function getBaileysOutboundQueue(): Queue<BaileysOutboundPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.baileysOutboundQueue) {
    globalForQueue.baileysOutboundQueue = new Queue<BaileysOutboundPayload>(
      BAILEYS_OUTBOUND_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.baileysOutboundQueue;
}

function getBaileysControlQueue(): Queue<BaileysControlPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.baileysControlQueue) {
    globalForQueue.baileysControlQueue = new Queue<BaileysControlPayload>(
      BAILEYS_CONTROL_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.baileysControlQueue;
}

/**
 * `jobId` estável só para quem precisa de deduplicação (agendamento).
 * BullMQ rejeita `:` no id. Sem `jobId`, o add continua único por chamada
 * — os outros envios de WhatsApp não mudam (`removeOnComplete: true`).
 *
 * O script `addStandardJob` grava o job numa operação atômica. Se o id já
 * existe, devolve o mesmo job e não cria outro.
 *
 * Job de agendamento não some ao completar: `removeOnComplete.age` é
 * 2× o lease de `SENDING`. Assim, um crash depois do envio e antes de
 * `SENT` não recria o mesmo `jobId` quando o lease expira.
 */
export function scheduledMessageBaileysJobId(scheduledMessageId: string): string {
  return `scheduled-message-${scheduledMessageId}`;
}

/** Teto de jobs de agendamento guardados no Redis (completos). A idade é o que cobre o lease. */
export const SCHEDULED_BAILEYS_JOB_KEEP_COUNT = 10_000;

/** Falha guardada como nos envios comuns: até 1000, sem apagar na hora. */
export const BAILEYS_OUTBOUND_REMOVE_ON_FAIL = { count: 1000 } as const;

export async function scheduledBaileysCompletedRetention(): Promise<{
  age: number;
  count: number;
}> {
  const { scheduledMessageSendingLeaseMs } = await import(
    "@/services/scheduled-messages-worker"
  );
  return {
    age: Math.ceil((2 * scheduledMessageSendingLeaseMs()) / 1000),
    count: SCHEDULED_BAILEYS_JOB_KEEP_COUNT,
  };
}

export class BaileysOutboundAlreadyQueuedError extends Error {
  constructor() {
    super("Envio Baileys deste agendamento já está na fila.");
    this.name = "BaileysOutboundAlreadyQueuedError";
  }
}

/** O job deste `jobId` esgotou as tentativas. Não há entrega pendente. */
export class BaileysOutboundJobFailedError extends Error {
  constructor() {
    super("Envio Baileys deste agendamento já falhou na fila.");
    this.name = "BaileysOutboundJobFailedError";
  }
}

export async function enqueueBaileysOutbound(
  payload: BaileysOutboundPayload,
  opts?: { jobId?: string },
) {
  const queue = getBaileysOutboundQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível enviar via Baileys");
    return null;
  }
  const jobId = opts?.jobId;
  if (!payload.proactive) {
    const mark = proactivePayloadMark();
    if (mark) payload = { ...payload, proactive: mark };
  }
  payload = {
    ...payload,
    guardVersion: PROACTIVE_GUARD_VERSION,
    // Trava de última milha: o consumidor perde o contexto, então o autor
    // (humano ou não) segue carimbado no payload.
    outboundSender: payload.outboundSender ?? outboundSenderMark(),
    outboundOrigin: payload.outboundOrigin ?? outboundOriginMark(),
  };
  const job = await queue.add("send", payload, {
    attempts: 4,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: jobId ? await scheduledBaileysCompletedRetention() : true,
    removeOnFail: BAILEYS_OUTBOUND_REMOVE_ON_FAIL,
    ...(jobId ? { jobId } : {}),
  });
  if (jobId && payload.messageId) {
    const stored = await queue.getJob(jobId);
    if (stored && "getState" in stored && typeof stored.getState === "function") {
      const state = await stored.getState();
      if (state === "failed") throw new BaileysOutboundJobFailedError();
    }
    const storedMessageId = stored?.data?.messageId;
    if (storedMessageId && storedMessageId !== payload.messageId) {
      throw new BaileysOutboundAlreadyQueuedError();
    }
  }
  return job;
}

export async function enqueueBaileysControl(payload: BaileysControlPayload) {
  const queue = getBaileysControlQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível controlar sessão Baileys");
    return null;
  }
  return queue.add(payload.action, payload, {
    removeOnComplete: true,
    removeOnFail: { count: 1000 },
  });
}

// ── Campaign queues ──────────────────────────────────────

function getCampaignDispatchQueue(): Queue<CampaignDispatchPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.campaignDispatchQueue) {
    globalForQueue.campaignDispatchQueue = new Queue<CampaignDispatchPayload>(
      CAMPAIGN_DISPATCH_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.campaignDispatchQueue;
}

function getCampaignSendQueue(): Queue<CampaignSendPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.campaignSendQueue) {
    globalForQueue.campaignSendQueue = new Queue<CampaignSendPayload>(
      CAMPAIGN_SEND_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.campaignSendQueue;
}

export async function enqueueCampaignDispatch(payload: CampaignDispatchPayload, delay?: number) {
  const queue = getCampaignDispatchQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível disparar campanha");
    return null;
  }
  return queue.add("dispatch", payload, {
    removeOnComplete: true,
    removeOnFail: { count: 1000 },
    ...(delay ? { delay } : {}),
  });
}

function campaignSendJobOptions(): JobsOptions {
  // Retries/backoff configuráveis via env para permitir afinar comportamento
  // sem rebuild. Defaults preservam o comportamento histórico (6 tentativas,
  // backoff exponencial iniciando em 3s).
  const attempts = readPositiveInt(process.env.WHATSAPP_MAX_ATTEMPTS, 6);
  const backoffDelay = readPositiveInt(process.env.WHATSAPP_BACKOFF_DELAY, 3000);
  return {
    removeOnComplete: true,
    removeOnFail: { count: 1000 },
    attempts,
    backoff: { type: "exponential", delay: backoffDelay },
  };
}

export async function enqueueCampaignSend(payload: CampaignSendPayload) {
  const queue = getCampaignSendQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível enviar mensagem de campanha");
    return null;
  }
  return queue.add("send", payload, campaignSendJobOptions());
}

/** Enfileira um lote de envios (evita N round-trips Redis no dispatch). */
export async function enqueueCampaignSendBulk(payloads: CampaignSendPayload[]) {
  const queue = getCampaignSendQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível enviar mensagem de campanha");
    return null;
  }
  if (payloads.length === 0) return [];
  const opts = campaignSendJobOptions();
  return queue.addBulk(
    payloads.map((data) => ({
      name: "send",
      data,
      opts,
    })),
  );
}

// ── Leads bulk queue ─────────────────────────────────────

function getLeadsBulkQueue(): Queue<LeadsBulkPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.leadsBulkQueue) {
    globalForQueue.leadsBulkQueue = new Queue<LeadsBulkPayload>(
      LEADS_BULK_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.leadsBulkQueue;
}

/**
 * Enfileira um job na fila `leads-bulk`.
 *
 * Os retries são pensados para erros transientes (DB indisponível, conflito
 * de stage por concorrência etc.). Falhas por-item (deal específico) são
 * registradas em `BulkOperation.errors` pelo próprio handler e NÃO causam
 * retry do job inteiro — o worker continua processando os demais itens.
 *
 * Defaults: 5 tentativas com backoff exponencial iniciando em 5s.
 * Override via `LEADS_BULK_MAX_ATTEMPTS` / `LEADS_BULK_BACKOFF_DELAY`.
 *
 * Retorna `null` se Redis estiver indisponível — o caller deve marcar o
 * `BulkOperation` como `FAILED` e responder 503 ao cliente (não deixar
 * o registro em PENDING para sempre).
 */
export async function enqueueLeadsBulk<P extends LeadsBulkPayload>(
  jobName: LeadsBulkJobName,
  payload: P,
  overrides?: JobsOptions,
) {
  const queue = getLeadsBulkQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível enfileirar leads-bulk");
    return null;
  }
  const attempts = readPositiveInt(process.env.LEADS_BULK_MAX_ATTEMPTS, 5);
  const backoffDelay = readPositiveInt(
    process.env.LEADS_BULK_BACKOFF_DELAY,
    5000,
  );
  const opts: JobsOptions = {
    removeOnComplete: true,
    removeOnFail: { count: 1000 },
    attempts,
    backoff: { type: "exponential", delay: backoffDelay },
    ...overrides,
  };
  return queue.add(jobName, payload, opts);
}

/**
 * Remove jobs ainda na fila (waiting/delayed) desta BulkOperation.
 * Job já ativo para no próximo chunk via `isOperationCancelled`.
 */
export async function removeQueuedBulkJobs(operationId: string): Promise<number> {
  let removed = 0;
  const queues = [getLeadsBulkQueue(), getImportEtlQueue()];
  for (const queue of queues) {
    if (!queue) continue;
    const jobs = await queue.getJobs(["wait", "waiting", "delayed", "paused"]);
    for (const job of jobs) {
      if (job.data && (job.data as { operationId?: string }).operationId === operationId) {
        try {
          await job.remove();
          removed += 1;
        } catch {
          /* job pode ter virado active entre o list e o remove */
        }
      }
    }
  }
  return removed;
}

// ── Import ETL queue ─────────────────────────────────────

function getImportEtlQueue(): Queue<ContactImportPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.importEtlQueue) {
    globalForQueue.importEtlQueue = new Queue<ContactImportPayload>(
      IMPORT_ETL_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.importEtlQueue;
}

/**
 * Enfileira um job de importação ETL.
 *
 * Retorna `null` se Redis estiver indisponível — o caller deve marcar o
 * `BulkOperation` como FAILED e responder 503 (não deixar PENDING órfão).
 *
 * Defaults: 3 tentativas com backoff exponencial iniciando em 10s. Falhas
 * por-linha são registradas em `BulkOperation.errors` e NÃO causam retry do
 * job inteiro — o handler continua processando as demais linhas.
 */
export async function enqueueImportEtl(
  jobName: ImportEtlJobName,
  payload: ContactImportPayload,
  overrides?: JobsOptions,
) {
  const queue = getImportEtlQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível enfileirar import-etl");
    return null;
  }
  const attempts = readPositiveInt(process.env.IMPORT_ETL_MAX_ATTEMPTS, 3);
  const backoffDelay = readPositiveInt(process.env.IMPORT_ETL_BACKOFF_DELAY, 10000);
  const opts: JobsOptions = {
    removeOnComplete: true,
    removeOnFail: { count: 1000 },
    attempts,
    backoff: { type: "exponential", delay: backoffDelay },
    ...overrides,
  };
  return queue.add(jobName, payload, opts);
}

// ── Meta webhook queue ───────────────────────────────────

function getMetaWebhookQueue(): Queue<MetaWebhookJobPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.metaWebhookQueue) {
    globalForQueue.metaWebhookQueue = new Queue<MetaWebhookJobPayload>(
      META_WEBHOOK_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.metaWebhookQueue;
}

/**
 * Enfileira um MetaWebhookEvent para processamento assíncrono pelo
 * `worker-meta-webhook`. `jobId = metaWebhookEventId` deduplica retries
 * da Meta (mesmo evento não vira dois jobs). O caller pode passar um
 * `jobId` determinístico próprio (ex.: hash do corpo — Instagram/Messenger)
 * para que um reenvio da Meta com o mesmo payload não vire segundo job.
 * BullMQ rejeita `:` em custom jobId — usar hífen.
 *
 * Retorna `null` se Redis indisponível — o caller deve responder 503
 * (Meta reintenta); não processar síncrono na API.
 */
export async function enqueueMetaWebhookEvent(
  payload: MetaWebhookJobPayload,
  opts?: { jobId?: string },
) {
  const queue = getMetaWebhookQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível enfileirar meta-webhook");
    return null;
  }
  const attempts = readPositiveInt(process.env.META_WEBHOOK_MAX_ATTEMPTS, 5);
  const backoffDelay = readPositiveInt(process.env.META_WEBHOOK_BACKOFF_DELAY, 2000);
  return queue.add("process", payload, {
    jobId: opts?.jobId || payload.metaWebhookEventId,
    removeOnComplete: true,
    removeOnFail: { count: 1000 },
    attempts,
    backoff: { type: "exponential", delay: backoffDelay },
  });
}

function getMetaAttachQueue(): Queue<MetaAttachPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.metaAttachQueue) {
    globalForQueue.metaAttachQueue = new Queue<MetaAttachPayload>(
      META_ATTACH_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.metaAttachQueue;
}

/**
 * Enfileira upload Graph + envio Cloud API de um anexo já persistido.
 * `jobId = meta-attach-${messageId}` deduplica retries do produtor.
 * BullMQ rejeita `:` em custom jobId — usar hífen.
 * Retorna `null` se enqueue falhar (Redis, jobId, fila) — o caller marca
 * a mensagem como failed (sem Graph sync na API).
 */
export async function enqueueMetaAttach(payload: MetaAttachPayload) {
  const queue = getMetaAttachQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível enfileirar meta-attach");
    return null;
  }
  const attempts = readPositiveInt(process.env.META_ATTACH_MAX_ATTEMPTS, 3);
  const backoffDelay = readPositiveInt(process.env.META_ATTACH_BACKOFF_DELAY, 2000);
  if (!payload.proactive) {
    const mark = proactivePayloadMark(payload.organizationId);
    if (mark) payload = { ...payload, proactive: mark };
  }
  payload = {
    ...payload,
    guardVersion: PROACTIVE_GUARD_VERSION,
    // Trava de última milha: o consumidor perde o contexto, então o autor
    // (humano ou não) segue carimbado no payload.
    outboundSender: payload.outboundSender ?? outboundSenderMark(),
    outboundOrigin: payload.outboundOrigin ?? outboundOriginMark(),
  };
  try {
    return await queue.add("process", payload, {
      jobId: `meta-attach-${payload.messageId}`,
      removeOnComplete: true,
      removeOnFail: { count: 1000 },
      attempts,
      backoff: { type: "exponential", delay: backoffDelay },
    });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : err },
      "[queue] falha ao enfileirar meta-attach — caller deve fazer fallback síncrono",
    );
    return null;
  }
}

function getMetaOutboundQueue(): Queue<MetaOutboundPayload> | null {
  const redis = getQueueRedis();
  if (!redis) return null;
  if (!globalForQueue.metaOutboundQueue) {
    globalForQueue.metaOutboundQueue = new Queue<MetaOutboundPayload>(
      META_OUTBOUND_QUEUE_NAME,
      { connection: redis },
    );
  }
  return globalForQueue.metaOutboundQueue;
}

/**
 * Enfileira sendText/sendTemplate Graph de uma mensagem já persistida (`pending`).
 * `jobId = meta-outbound-${messageId}` deduplica retries do produtor.
 * BullMQ rejeita `:` em custom jobId — usar hífen.
 * Retorna `null` se enqueue falhar (Redis, jobId, fila) — o caller marca
 * a mensagem como failed (sem Graph sync na API).
 */
export async function enqueueMetaOutbound(payload: MetaOutboundPayload) {
  const queue = getMetaOutboundQueue();
  if (!queue) {
    log.warn("[queue] Redis indisponível — não é possível enfileirar meta-outbound");
    return null;
  }
  const attempts = readPositiveInt(process.env.META_OUTBOUND_MAX_ATTEMPTS, 3);
  const backoffDelay = readPositiveInt(process.env.META_OUTBOUND_BACKOFF_DELAY, 2000);
  if (!payload.proactive) {
    const mark = proactivePayloadMark(payload.organizationId);
    if (mark) payload = { ...payload, proactive: mark };
  }
  payload = {
    ...payload,
    guardVersion: PROACTIVE_GUARD_VERSION,
    // Trava de última milha: o consumidor perde o contexto, então o autor
    // (humano ou não) segue carimbado no payload.
    outboundSender: payload.outboundSender ?? outboundSenderMark(),
    outboundOrigin: payload.outboundOrigin ?? outboundOriginMark(),
  };
  try {
    return await queue.add("process", payload, {
      jobId: `meta-outbound-${payload.messageId}`,
      removeOnComplete: true,
      removeOnFail: { count: 1000 },
      attempts,
      backoff: { type: "exponential", delay: backoffDelay },
    });
  } catch (err) {
    // Contrato: null → caller faz sendText síncrono. Sem isso, add()
    // throw vira 500 depois da mensagem já persistida como pending
    // (toast "erro ao enviar" + relógio eterno se o worker não pegar).
    log.warn(
      { err: err instanceof Error ? err.message : err },
      "[queue] falha ao enfileirar meta-outbound — caller deve fazer fallback síncrono",
    );
    return null;
  }
}

// ── Helpers privados ─────────────────────────────────────

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}
