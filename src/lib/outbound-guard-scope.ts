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
  /** Teto por conversa: em quanto tempo a janela esvazia. */
  retryAfterMs?: number;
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
  /**
   * Interno: escopo proativo vigente quando `origin` foi declarada. Se hoje há OUTRO escopo proativo, ele foi aberto depois (mais
   * interno) e vence a declaração herdada.
   */
  declaredUnderProactive?: object | null;
  /** Interno: escopo proativo vigente quando `sender` foi declarado (mesma regra, para o autor). */
  senderDeclaredUnderProactive?: object | null;
};

const globalForScope = globalThis as unknown as { __outboundGuardScope?: AsyncLocalStorage<OutboundGuardScope> };
const scopeStorage: AsyncLocalStorage<OutboundGuardScope> =
  globalForScope.__outboundGuardScope ?? new AsyncLocalStorage<OutboundGuardScope>();
globalForScope.__outboundGuardScope = scopeStorage;

/** Roda `fn` com autor/org declarados (consumidores de fila). */
export function withOutboundGuardScope<T>(scope: OutboundGuardScope, fn: () => T | Promise<T>): Promise<T> {
  // Mescla com o escopo externo (escopo interno vence campo a campo).
  const merged: OutboundGuardScope = { ...scopeStorage.getStore(), ...scope };
  // Origem: o escopo mais INTERNO vence. campaignTrigger interno derruba a
  // origem herdada (a menos que declare a sua) e, ao declarar origem, fixa o
  // escopo proativo vigente para detectar um aberto depois (mais interno).
  if (scope.campaignTrigger && !scope.origin) delete merged.origin;
  if (scope.origin) {
    merged.declaredUnderProactive = currentProactiveSendScope() ?? null;
  }
  // Autor: mesma regra do escopo mais interno. Declarar sender fixa o escopo
  // proativo vigente; campaignTrigger interno sem novo autor derruba "human".
  if (scope.sender) merged.senderDeclaredUnderProactive = currentProactiveSendScope() ?? null;
  else if (scope.campaignTrigger && merged.sender === "human") merged.sender = "nonhuman";
  return scopeStorage.run(merged, async () => fn());
}

/** Carimbo do autor para o payload da fila, lido do contexto no enfileiramento. */
export function outboundSenderMark(): OutboundSender {
  return resolveOutboundSender();
}

export function resolveOutboundSender(): OutboundSender {
  const store = scopeStorage.getStore();
  const declared = store?.sender;
  if (declared) {
    // Escopo proativo aberto DEPOIS da declaração (mais interno) força nonhuman:
    // automação de message_sent rodando dentro do consumidor de envio humano.
    const proactive = currentProactiveSendScope();
    const proactiveIsInner = !!proactive && (store?.senderDeclaredUnderProactive ?? null) !== proactive;
    if (declared === "human" && (store?.campaignTrigger || proactiveIsInner)) return "nonhuman";
    return declared;
  }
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
  const proactive = currentProactiveSendScope();
  // Escopo proativo aberto DEPOIS da declaração (mais interno) vence a origem
  // herdada: ex.: automação de message_sent rodando dentro do consumidor.
  // campaignTrigger envolve a automação disparada por campanha (inclusive o
  // escopo proativo dela) e por isso vence o escopo proativo.
  if (declared?.campaignTrigger) return "campaign";
  const proactiveIsInner = !!proactive && (declared?.declaredUnderProactive ?? null) !== proactive;
  if (proactiveIsInner) return proactive.origin;
  if (declared?.origin) return declared.origin;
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
