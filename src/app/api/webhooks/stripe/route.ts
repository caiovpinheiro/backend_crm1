/**
 * Webhook Stripe (PR 6.3).
 *
 * Recebe eventos relevantes pra manter `OrganizationSubscription` em sync.
 *
 * Eventos tratados:
 *   - customer.subscription.created
 *   - customer.subscription.updated
 *   - customer.subscription.deleted
 *   - invoice.payment_failed         → status PAST_DUE / UNPAID
 *   - invoice.payment_succeeded      → audit log + atualiza period
 *
 * Seguranca:
 *   1. Verifica assinatura HMAC com STRIPE_WEBHOOK_SECRET (rejeita 401 se invalida).
 *   2. Body raw — Next.js da `await req.text()` — nao parsear como json antes.
 *   3. Replay: o `t=` do cabecalho (coberto pelo HMAC) tem de estar a no
 *      maximo `SIGNATURE_TOLERANCE_SEC` do relogio. O SDK ja confere com o
 *      padrao dele; a rota confere de novo para nao depender desse padrao.
 *      Retentativa legitima do Stripe chega com assinatura nova (t novo).
 *
 * Idempotencia (E0.6 — o evento so conta como processado depois do efeito):
 *   a. `stripe:event:v2:<id>:applied` no Redis = "ja aplicado". Gravado SO depois do
 *      commit do efeito (antes era gravado antes, e um 500 fazia a
 *      retentativa do Stripe cair em "deduped" e o evento se perdia).
 *   b. `stripe:event:v2:<id>:processing` = reserva curta (SET NX com token)
 *      para que duas entregas simultaneas nao processem juntas; quem perde
 *      recebe 409 e o Stripe tenta de novo depois. Falha no processamento
 *      solta a reserva (so se ainda for nossa); queda do processo deixa a
 *      reserva expirar sozinha.
 *   c. A garantia de "uma vez so" NAO depende do Redis: o efeito e a linha
 *      de auditoria com id deterministico `stripe:<event.id>` sao gravados
 *      na MESMA transacao, com a linha de auditoria inserida antes do
 *      efeito via INSERT ... ON CONFLICT DO NOTHING. A PK de `audit_logs`
 *      serializa entregas concorrentes; se a linha ja existe, o efeito ja
 *      foi aplicado e a entrega so confirma. Cobre reserva expirada, Redis
 *      fora, queda no meio (rollback: nem efeito nem marca) e falha depois
 *      do commit (a marca do Redis nao gravou ou a resposta se perdeu).
 *   d. Ordem: o Stripe nao garante ordem, e agora a retentativa de um evento
 *      que falhou chega depois de eventos mais novos. Por organizacao, a
 *      transacao pega `pg_advisory_xact_lock` e compara `event.created` com o
 *      maior ja registrado no ledger; evento mais velho fica registrado como
 *      `stripe_event_ignored_stale` e nao escreve (snapshot antigo nao
 *      reativa assinatura cancelada).
 *   e. Stripe desligado (sem chave ou sem SDK) responde 503, nao 200: um
 *      200 confirmaria a entrega e o evento se perderia.
 *
 * NAO bloqueia long. Operacoes pesadas seriam delegadas a worker; aqui
 * fazemos updates simples no DB + audit log.
 */
import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";

// prismaBase: webhook externo, sem sessao nem organizationId no contexto —
// a org vem do metadata da assinatura do Stripe.
import { prismaBase } from "@/lib/prisma-base";
import { getLogger } from "@/lib/logger";
import { getStripeAdapter } from "@/lib/billing/stripe";
import { cache } from "@/lib/cache";

const logger = getLogger("stripe.webhook");

export const runtime = "nodejs"; // webhooks precisam de node runtime
export const dynamic = "force-dynamic";

/** "Ja aplicado": cobre com folga os 3 dias de retentativa do Stripe. */
const DEDUPE_TTL_SEC = 7 * 24 * 60 * 60;
/**
 * Reserva de processamento. Maior que o pior caso de uma entrega
 * (transacao interativa: maxWait 2 s + timeout 5 s do Prisma), menor que o
 * intervalo da 1a retentativa do Stripe — reserva orfa de um processo que
 * caiu nao bloqueia a retentativa seguinte.
 */
const PROCESSING_TTL_SEC = 60;
/** Mesmo padrao do SDK do Stripe (`constructEvent`, 300 s). */
const SIGNATURE_TOLERANCE_SEC = 300;

/** Prefixo do id da linha de auditoria que marca o evento como aplicado. */
const STRIPE_EFFECT_ID_PREFIX = "stripe:";

type StripeEvent = { id?: string; type: string; created?: number; data: { object: unknown } };
type Tx = Prisma.TransactionClient;
type DispatchResult = "applied" | "already_applied" | "stale_ignored" | "no_effect";
/** Identidade do evento que vai para o ledger. `created` em segundos unix. */
type EventRef = { id: string; type: string; created: number };

/**
 * Namespace v2 de proposito: `stripe:event:<id>` (v1) era gravado ANTES do
 * processamento e pode marcar evento que nunca foi aplicado. v1 e ignorada.
 */
function doneKey(eventId: string): string {
  return `stripe:event:v2:${eventId}:applied`;
}

function processingKey(eventId: string): string {
  return `stripe:event:v2:${eventId}:processing`;
}

/** `t=<unix>` do cabecalho `stripe-signature`. `null` se ausente/invalido. */
function signatureTimestamp(header: string): number | null {
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2);
    if (k?.trim() === "t" && v && /^\d+$/.test(v.trim())) return Number(v.trim());
  }
  return null;
}

export async function POST(req: Request) {
  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ error: "missing signature" }, { status: 400 });
  }

  const rawBody = await req.text();
  const stripe = await getStripeAdapter();
  if (!stripe.enabled) {
    // Nao-2xx: se o endpoint estiver cadastrado no Stripe, o evento fica
    // na retentativa em vez de ser confirmado e perdido.
    logger.warn("[webhooks/stripe] recebido mas stripe desabilitado — 503");
    return NextResponse.json({ error: "stripe disabled" }, { status: 503 });
  }

  let event: StripeEvent;
  try {
    event = stripe.verifyWebhook(rawBody, signature) as StripeEvent;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "[webhooks/stripe] assinatura invalida",
    );
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  // Replay: o `t` ja foi autenticado pelo HMAC acima.
  const ts = signatureTimestamp(signature);
  const nowSec = Math.floor(Date.now() / 1000);
  if (ts === null || Math.abs(nowSec - ts) > SIGNATURE_TOLERANCE_SEC) {
    logger.warn(
      { eventType: event.type, skewSec: ts === null ? null : nowSec - ts },
      "[webhooks/stripe] timestamp da assinatura fora da tolerancia — replay recusado",
    );
    return NextResponse.json({ error: "timestamp outside tolerance" }, { status: 400 });
  }

  const eventId = typeof event.id === "string" ? event.id.trim() : "";
  if (!eventId) {
    // Todo evento real do Stripe tem id. Sem ele nao ha como garantir
    // "uma vez so" — recusa em vez de aplicar sem marca.
    logger.warn({ eventType: event.type }, "[webhooks/stripe] evento sem id — recusado");
    return NextResponse.json({ error: "missing event id" }, { status: 400 });
  }

  // `created` ordena os efeitos da org (ver `lockOrgAndCheckStale`). Todo
  // evento real tem. Sem ele, ou no futuro alem da tolerancia, o evento
  // furaria (ou envenenaria) a ordem — recusa; a retentativa resolve skew.
  const created =
    typeof event.created === "number" && Number.isInteger(event.created) ? event.created : null;
  if (created === null || created > nowSec + SIGNATURE_TOLERANCE_SEC) {
    logger.warn(
      { eventType: event.type, eventId, aheadSec: created === null ? null : created - nowSec },
      "[webhooks/stripe] created ausente ou no futuro — recusado",
    );
    return NextResponse.json({ error: "invalid event created" }, { status: 400 });
  }

  // Caminho rapido: ja aplicado.
  if (await cache.get<boolean>(doneKey(eventId))) {
    return NextResponse.json({ ok: true, deduped: true });
  }

  const token = randomUUID();
  if (!(await cache.tryClaim(processingKey(eventId), PROCESSING_TTL_SEC, token))) {
    // Outra entrega do mesmo evento esta em andamento. Nao-2xx: o Stripe
    // tenta de novo mais tarde e cai no caminho rapido ou no ledger.
    return NextResponse.json({ ok: false, inProgress: true }, { status: 409 });
  }

  // A entrega concorrente pode ter terminado entre o `get` e o claim.
  if (await cache.get<boolean>(doneKey(eventId))) {
    await releaseReservation(eventId, token);
    return NextResponse.json({ ok: true, deduped: true });
  }

  let result: DispatchResult;
  try {
    result = await dispatch({ id: eventId, type: event.type, created }, event.data?.object);
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), type: event.type, eventId },
      "[webhooks/stripe] erro ao processar",
    );
    await releaseReservation(eventId, token);
    // Stripe re-tenta em 5xx. Nada foi marcado: a retentativa processa.
    return NextResponse.json({ error: "processing failed" }, { status: 500 });
  }

  // Efeito ja commitado (ou nao havia efeito). Se esta marca falhar, o
  // ledger no banco segura a retentativa.
  await cache.set(doneKey(eventId), true, DEDUPE_TTL_SEC);
  // Com a marca gravada, a reserva nao protege mais nada.
  await cache.del(processingKey(eventId));

  logger.info({ eventId, type: event.type, disposition: result }, "[webhooks/stripe] processado");
  if (result === "already_applied") {
    return NextResponse.json({ ok: true, alreadyApplied: true });
  }
  if (result === "stale_ignored") {
    return NextResponse.json({ ok: true, stale: true });
  }
  return NextResponse.json({ ok: true });
}

/** Solta a reserva so se ainda for desta entrega (nao a de quem a pegou depois de expirar). */
async function releaseReservation(eventId: string, token: string): Promise<void> {
  try {
    const owner = await cache.getText(processingKey(eventId));
    if (owner === token) await cache.del(processingKey(eventId));
  } catch {
    // Reserva expira sozinha em PROCESSING_TTL_SEC.
  }
}

async function dispatch(ev: EventRef, object: unknown): Promise<DispatchResult> {
  switch (ev.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
      return handleSubscriptionUpdate(ev, object);
    case "customer.subscription.deleted":
      return handleSubscriptionDeleted(ev, object);
    case "invoice.payment_failed":
      return handlePaymentFailed(ev, object);
    case "invoice.payment_succeeded":
      return handlePaymentSucceeded(ev, object);
    default:
      logger.debug({ type: ev.type }, "[webhooks/stripe] tipo nao tratado");
      return "no_effect";
  }
}

/**
 * Serializa os efeitos Stripe da organizacao (lock transacional, solto no
 * commit/rollback) e diz se o evento e mais velho que o ultimo registrado.
 * Mesmo segundo nao conta como velho (resolucao do Stripe e de segundos;
 * empate = ultimo a processar vence). `created` ja validado no POST.
 */
async function lockOrgAndCheckStale(
  tx: Tx,
  organizationId: string,
  created: number,
): Promise<boolean> {
  // Parametrizado; chave de lock por org, nao le dado de outra org.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"stripe-sub:" + organizationId}))`;
  const rows = await tx.auditLog.findMany({
    where: { organizationId, id: { startsWith: STRIPE_EFFECT_ID_PREFIX } },
    select: { metadata: true },
  });
  let latest = -Infinity;
  for (const r of rows) {
    const c = Number((r.metadata as { stripeEventCreated?: unknown } | null)?.stripeEventCreated);
    if (Number.isFinite(c) && c > latest) latest = c;
  }
  return created < latest;
}

/**
 * Insere a linha de auditoria que marca o evento como registrado. `false` =
 * ja existia (outra entrega registrou) — o chamador NAO aplica o efeito.
 * Entrega concorrente espera o commit/rollback da primeira na PK.
 */
async function claimEffect(
  tx: Tx,
  ev: EventRef,
  input: {
    organizationId: string;
    action: string;
    metadata: Record<string, unknown>;
  },
): Promise<boolean> {
  const { count } = await tx.auditLog.createMany({
    data: [
      {
        id: STRIPE_EFFECT_ID_PREFIX + ev.id,
        organizationId: input.organizationId,
        actorId: null,
        actorEmail: null,
        actorIsSuperAdmin: false,
        entity: "organization",
        entityId: input.organizationId,
        action: input.action,
        metadata: {
          ...input.metadata,
          stripeEventId: ev.id,
          stripeEventType: ev.type,
          stripeEventCreated: ev.created,
        } as Prisma.InputJsonValue,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

/**
 * Passo comum dentro da transacao: lock da org, ordem e ledger. Devolve
 * `null` quando o chamador deve aplicar o efeito.
 */
async function gate(
  tx: Tx,
  ev: EventRef,
  input: { organizationId: string; action: string; metadata: Record<string, unknown> },
): Promise<DispatchResult | null> {
  if (await lockOrgAndCheckStale(tx, input.organizationId, ev.created)) {
    const recorded = await claimEffect(tx, ev, {
      organizationId: input.organizationId,
      action: "stripe_event_ignored_stale",
      metadata: { ...input.metadata, skippedAction: input.action },
    });
    logger.warn(
      { eventId: ev.id, type: ev.type, organizationId: input.organizationId },
      "[webhooks/stripe] evento mais velho que o ultimo aplicado — sem efeito",
    );
    return recorded ? "stale_ignored" : "already_applied";
  }
  if (!(await claimEffect(tx, ev, input))) return "already_applied";
  return null;
}

/** Org do metadata pode nao existir (FK do ledger e da assinatura). */
async function orgExists(tx: Tx, organizationId: string): Promise<boolean> {
  const org = await tx.organization.findUnique({
    where: { id: organizationId },
    select: { id: true },
  });
  return org !== null;
}

async function handleSubscriptionUpdate(ev: EventRef, payload: unknown): Promise<DispatchResult> {
  const sub = payload as {
    id: string;
    status: string;
    customer: string;
    current_period_start: number;
    current_period_end: number;
    cancel_at_period_end: boolean;
    metadata?: { organization_id?: string; plan_key?: string };
  };

  const organizationId = sub.metadata?.organization_id;
  if (!organizationId) {
    logger.warn(
      { subId: sub.id },
      "[webhooks/stripe] subscription sem metadata.organization_id — ignorando",
    );
    return "no_effect";
  }

  const planKey = sub.metadata?.plan_key ?? "free";
  const status = mapStripeStatus(sub.status);
  const fields = {
    planKey,
    status,
    stripeCustomerId: sub.customer,
    stripeSubscriptionId: sub.id,
    currentPeriodStart: new Date(sub.current_period_start * 1000),
    currentPeriodEnd: new Date(sub.current_period_end * 1000),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
  };

  return prismaBase.$transaction(async (tx) => {
    if (!(await orgExists(tx, organizationId))) {
      logger.warn({ subId: sub.id }, "[webhooks/stripe] organization_id do metadata nao existe");
      return "no_effect";
    }
    const stop = await gate(tx, ev, {
      organizationId,
      action: "subscription_updated",
      metadata: { planKey, status: sub.status, stripeSubId: sub.id },
    });
    if (stop) return stop;
    await tx.organizationSubscription.upsert({
      where: { organizationId },
      update: fields,
      create: { organizationId, ...fields },
    });
    return "applied";
  });
}

async function handleSubscriptionDeleted(ev: EventRef, payload: unknown): Promise<DispatchResult> {
  const sub = payload as {
    id: string;
    metadata?: { organization_id?: string };
  };
  const organizationId = sub.metadata?.organization_id;
  if (!organizationId) return "no_effect";

  return prismaBase.$transaction(async (tx) => {
    if (!(await orgExists(tx, organizationId))) return "no_effect";
    const existing = await tx.organizationSubscription.findUnique({
      where: { organizationId },
      select: { id: true },
    });
    // Sem assinatura local: registra o cancelamento no ledger mesmo assim
    // (marca de ordem), para que um `created`/`updated` mais velho que
    // chegue depois nao crie uma assinatura ativa. Antes o `update` lancava
    // P2025 → 500 (e, com o dedupe pos-processamento, 3 dias de retentativa).
    const stop = await gate(tx, ev, {
      organizationId,
      action: "subscription_canceled",
      metadata: existing
        ? { stripeSubId: sub.id }
        : { stripeSubId: sub.id, disposition: "no_local_subscription" },
    });
    if (stop) return stop;
    if (!existing) return "applied";
    await tx.organizationSubscription.update({
      where: { id: existing.id },
      data: { status: "CANCELED", planKey: "free" },
    });
    return "applied";
  });
}

async function handlePaymentFailed(ev: EventRef, payload: unknown): Promise<DispatchResult> {
  const inv = payload as {
    subscription?: string;
    customer?: string;
    attempt_count?: number;
  };
  if (!inv.subscription) return "no_effect";
  const stripeSubId = inv.subscription;

  return prismaBase.$transaction(async (tx) => {
    const sub = await tx.organizationSubscription.findUnique({
      where: { stripeSubscriptionId: stripeSubId },
      select: { id: true, organizationId: true },
    });
    if (!sub) return "no_effect";
    const newStatus = (inv.attempt_count ?? 0) >= 3 ? "UNPAID" : "PAST_DUE";
    const stop = await gate(tx, ev, {
      organizationId: sub.organizationId,
      action: "payment_failed",
      metadata: {
        attemptCount: inv.attempt_count ?? 0,
        newStatus,
        stripeSubId,
      },
    });
    if (stop) return stop;
    await tx.organizationSubscription.update({
      where: { id: sub.id },
      data: { status: newStatus },
    });
    return "applied";
  });
}

async function handlePaymentSucceeded(ev: EventRef, payload: unknown): Promise<DispatchResult> {
  const inv = payload as {
    subscription?: string;
    period_end?: number;
  };
  if (!inv.subscription) return "no_effect";
  const stripeSubId = inv.subscription;

  return prismaBase.$transaction(async (tx) => {
    const sub = await tx.organizationSubscription.findUnique({
      where: { stripeSubscriptionId: stripeSubId },
      select: { id: true, organizationId: true },
    });
    if (!sub) return "no_effect";
    const stop = await gate(tx, ev, {
      organizationId: sub.organizationId,
      action: "payment_succeeded",
      metadata: { stripeSubId },
    });
    if (stop) return stop;
    await tx.organizationSubscription.update({
      where: { id: sub.id },
      data: { status: "ACTIVE" },
    });
    return "applied";
  });
}

function mapStripeStatus(s: string): "ACTIVE" | "TRIALING" | "PAST_DUE" | "UNPAID" | "CANCELED" {
  switch (s) {
    case "trialing":
      return "TRIALING";
    case "past_due":
      return "PAST_DUE";
    case "unpaid":
      return "UNPAID";
    case "canceled":
    case "incomplete_expired":
      return "CANCELED";
    case "active":
    case "incomplete":
    default:
      return "ACTIVE";
  }
}
