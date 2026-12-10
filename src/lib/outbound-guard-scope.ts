/**
 * Autor e escopo do envio para a trava de última milha (parte leve: sem
 * BullMQ nem Redis, para o enfileiramento importar sem arrastar a trava).
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { currentProactiveSendScope } from "@/lib/proactive-send-guard";
import { getActorContext } from "@/lib/request-context";

export const OUTBOUND_GUARD_BLOCKED_CODE = "OUTBOUND_GUARD_BLOCKED";

/** Envio retido pela trava (por código: serve também para erro vindo de outro módulo). */
export type OutboundGuardBlocked = Error & {
  code: typeof OUTBOUND_GUARD_BLOCKED_CODE;
  reason: string;
  origin: string;
};

export function isOutboundGuardBlockedError(err: unknown): err is OutboundGuardBlocked {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === OUTBOUND_GUARD_BLOCKED_CODE;
}

export type OutboundSender = "human" | "nonhuman";

export type OutboundGuardScope = {
  /** Autor declarado (consumidor de fila: vem do carimbo do enfileiramento). */
  sender?: OutboundSender;
  /** Org canônica (consumidor de fila sem contexto de requisição). */
  organizationId?: string | null;
  /** Origem carimbada no enfileiramento (consumidor de fila sem contexto de ator). */
  origin?: string;
  /**
   * Execução de automação disparada por campanha (`campaign_trigger`): o envio
   * conta como "campaign" (duplicata retida, sem registrar no disjuntor).
   */
  campaignTrigger?: boolean;
};

const globalForScope = globalThis as unknown as { __outboundGuardScope?: AsyncLocalStorage<OutboundGuardScope> };
const scopeStorage: AsyncLocalStorage<OutboundGuardScope> =
  globalForScope.__outboundGuardScope ?? new AsyncLocalStorage<OutboundGuardScope>();
globalForScope.__outboundGuardScope = scopeStorage;

/** Roda `fn` com autor/org declarados (consumidores de fila). */
export function withOutboundGuardScope<T>(scope: OutboundGuardScope, fn: () => T | Promise<T>): Promise<T> {
  // Mescla com o escopo externo (escopo interno vence campo a campo).
  return scopeStorage.run({ ...scopeStorage.getStore(), ...scope }, async () => fn());
}

/** Carimbo do autor para o payload da fila, lido do contexto no enfileiramento. */
export function outboundSenderMark(): OutboundSender {
  return resolveOutboundSender();
}

export function resolveOutboundSender(): OutboundSender {
  const declared = scopeStorage.getStore()?.sender;
  if (declared) return declared;
  let actor: string | undefined;
  try {
    actor = getActorContext()?.type;
  } catch {
    actor = undefined;
  }
  // Humano é a exceção e precisa ser positivamente identificado.
  return actor === "HUMAN" ? "human" : "nonhuman";
}

/** Carimbo da origem real para o payload da fila, lido do contexto no enfileiramento. */
export function outboundOriginMark(): string {
  return resolveOutboundOrigin();
}

export function resolveOutboundOrigin(): string {
  const declared = scopeStorage.getStore();
  if (declared?.origin) return declared.origin;
  if (declared?.campaignTrigger) return "campaign";
  const proactive = currentProactiveSendScope();
  if (proactive) return proactive.origin;
  try {
    return (getActorContext()?.type ?? "unknown").toLowerCase();
  } catch {
    return "unknown";
  }
}


/** Escopo declarado (consumidor de fila), se houver. */
export function outboundGuardScope(): OutboundGuardScope | undefined {
  return scopeStorage.getStore();
}
