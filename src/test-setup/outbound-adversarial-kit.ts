/**
 * Kit dos testes adversariais do bloqueio por contato (PR 421): monta o mundo
 * em memória, o cliente REAL da Meta (só a rede é simulada) e atalhos para
 * "tentar enviar como X". Cada teste prova duas coisas: a exceção certa E que
 * nenhuma chamada de envio chegou ao provedor.
 */
import { expect } from "vitest";

import { OutboundGuardBlockedError } from "@/lib/outbound-guard";
import { declareApiIndividualReply, isProactiveSendHeldError, withProactiveSendScope, type ProactiveOrigin, type ProactiveScopeExtra } from "@/lib/proactive-send-guard";
import { inOrg, installWorld, metaHarness, uninstallWorld, type MetaHarness } from "@/test-setup/outbound-harness";
import type { OutboundWorld } from "@/test-setup/outbound-world";

export const PHONE = "+5511987654321";
export const ORG = "org-1";

export type Kit = {
  world: OutboundWorld;
  meta: MetaHarness;
  /** Contato bloqueado há 48 h, com o telefone PHONE. */
  blocked: { id: string };
  /** Conversa ativa do contato bloqueado no canal ch-1. */
  conv: { id: string };
};

export async function setupKit(categories: Record<string, string> = {}): Promise<Kit> {
  const world = installWorld();
  const meta = await metaHarness(categories);
  const blocked = world.contact({ id: "ct-blocked", phone: PHONE });
  world.block(blocked.id);
  const conv = world.conversation({ contactId: blocked.id });
  return { world, meta, blocked, conv };
}

export function teardownKit(): void {
  uninstallWorld();
}

/** Roda `fn` como pessoa na tela (sem escopo proativo), ou dentro do escopo de origem dado. */
export function as<T>(origin: ProactiveOrigin | "pessoa", fn: () => Promise<T>, extra?: ProactiveScopeExtra, contactId?: string): Promise<T> {
  if (origin === "pessoa") return inOrg(fn);
  return inOrg(() => withProactiveSendScope(origin, fn, ORG, contactId, extra));
}

/** Rota de API individual: escopo `api_external` com a resposta declarada à conversa (o que a rota faz no código). */
export function asApiReply<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
  return inOrg(() =>
    withProactiveSendScope("api_external", async () => {
      declareApiIndividualReply(conversationId);
      return fn();
    }, ORG),
  );
}

/** Escopos aninhados, do mais externo ao mais interno (cada um com seus extras). */
export function nested<T>(chain: Array<[ProactiveOrigin, ProactiveScopeExtra?, string?]>, fn: () => Promise<T>): Promise<T> {
  const run = (i: number): Promise<T> => {
    if (i >= chain.length) return fn();
    const [origin, extra, contactId] = chain[i]!;
    return withProactiveSendScope(origin, () => run(i + 1), ORG, contactId, extra);
  };
  return inOrg(() => run(0));
}

// Acesso por colchetes: o inventário estático de chamadas de envio (proactive-send-coverage) olha só código de produção.
export const text = (k: Kit, to = PHONE) => () => k.meta.client["sendText"](to, "Olá");
export const template = (k: Kit, name: string, to = PHONE) => () => k.meta.client["sendTemplate"](to, name, "pt_BR");

/** Barrado de forma terminal pelo bloqueio, sem chamada ao provedor. */
export async function expectBlocked(k: Kit, run: () => Promise<unknown>): Promise<void> {
  const before = k.meta.providerCalls();
  const err = await run().then(() => null, (e: unknown) => e);
  expect(err, "deveria ter sido barrado").toBeInstanceOf(OutboundGuardBlockedError);
  expect(err).toMatchObject({ reason: "contact_opted_out" });
  expect(k.meta.providerCalls()).toBe(before);
}

/** Retido (falha segura), sem chamada ao provedor. */
export async function expectHeld(k: Kit, run: () => Promise<unknown>, reason?: string): Promise<void> {
  const before = k.meta.providerCalls();
  const err = await run().then(() => null, (e: unknown) => e);
  expect(isProactiveSendHeldError(err), `deveria ter sido retido, veio ${String(err)}`).toBe(true);
  if (reason) expect(err).toMatchObject({ reason });
  expect(k.meta.providerCalls()).toBe(before);
}

/** Liberado: chegou ao provedor exatamente uma vez. */
export async function expectSent(k: Kit, run: () => Promise<unknown>): Promise<void> {
  const before = k.meta.providerCalls();
  await run();
  expect(k.meta.providerCalls()).toBe(before + 1);
}
