/**
 * Asserções declaradas de um turno (`expect` do caso), compartilhadas pelas
 * camadas 1 e 2 do corpus (E1.0).
 */

import { expect } from "vitest";

import type { DecisionRecord, TurnExpect } from "./contract";

export function matchesListCheck(items: string[], needle: string): boolean {
  return items.some((g) => g === needle || g.startsWith(`${needle}:`) || g.includes(needle));
}

/** Confere as asserções declaradas de um turno. Devolve quantas asserções reservadas (não avaliadas) o turno tem. */
export function assertDeclared(record: DecisionRecord, exp: TurnExpect, where: string): number {
  if (exp.outcome !== undefined) expect(record.outcome, `${where}: resultado`).toBe(exp.outcome);
  if (exp.handoff !== undefined) {
    if (typeof exp.handoff === "boolean") {
      expect(record.handoff !== null, `${where}: transferência`).toBe(exp.handoff);
    } else {
      expect(record.handoff, `${where}: transferência`).not.toBeNull();
      if (exp.handoff.cause !== undefined) expect(record.handoff?.cause, `${where}: causa da transferência`).toBe(exp.handoff.cause);
      if (exp.handoff.destination) {
        expect(record.handoff?.destination?.type, `${where}: destino`).toBe(exp.handoff.destination.type);
        if (exp.handoff.destination.id !== undefined) expect(record.handoff?.destination?.id, `${where}: id do destino`).toBe(exp.handoff.destination.id);
      }
    }
  }
  if (exp.closed !== undefined) expect(record.closed, `${where}: encerrado`).toBe(exp.closed);
  if (exp.executedActions) expect(record.executedActions, `${where}: ações executadas`).toEqual(exp.executedActions);
  if (exp.discardedActions) expect(record.discardedActions, `${where}: ações descartadas`).toEqual(exp.discardedActions);
  if (exp.tools) expect(record.tools, `${where}: ferramentas`).toEqual(exp.tools);
  for (const t of exp.offeredTools?.includes ?? []) expect(record.offeredTools ?? [], `${where}: ferramenta oferecida`).toContain(t);
  for (const t of exp.offeredTools?.excludes ?? []) expect(record.offeredTools ?? [], `${where}: ferramenta oferecida`).not.toContain(t);
  for (const g of exp.guards?.includes ?? []) expect(matchesListCheck(record.guards, g), `${where}: guarda "${g}" deveria ter sido acionada; acionadas: ${JSON.stringify(record.guards)}`).toBe(true);
  for (const g of exp.guards?.excludes ?? []) expect(matchesListCheck(record.guards, g), `${where}: guarda "${g}" não deveria ter sido acionada`).toBe(false);
  for (const s of exp.steps?.includes ?? []) expect(record.steps, `${where}: etapa do rastro`).toContain(s);
  for (const s of exp.steps?.excludes ?? []) expect(record.steps, `${where}: etapa do rastro`).not.toContain(s);
  if (exp.stage !== undefined) expect(record.stage, `${where}: etapa da conversa`).toBe(exp.stage);
  if (exp.owner !== undefined) expect(record.owner, `${where}: dono da conversa`).toBe(exp.owner);
  if (exp.handoffRouting) {
    const got = record.handoffRouting ?? { ownership: null, keepDealOwner: null };
    if (exp.handoffRouting.ownership !== undefined) expect(got.ownership, `${where}: modo de propriedade do destino`).toBe(exp.handoffRouting.ownership);
    if (exp.handoffRouting.keepDealOwner !== undefined) expect(got.keepDealOwner, `${where}: negócio fica com o dono atual`).toBe(exp.handoffRouting.keepDealOwner);
  }
  if (exp.appliedRuleId !== undefined) expect(record.appliedRuleId, `${where}: regra aplicada`).toBe(exp.appliedRuleId);
  if (exp.themeId !== undefined) expect(record.themeId, `${where}: assunto`).toBe(exp.themeId);
  if (exp.modelCalls) expect(record.modelCalls, `${where}: chamadas ao modelo`).toEqual(exp.modelCalls);
  for (const t of exp.promptSections?.includes ?? []) expect(matchesListCheck(record.promptSections ?? [], t), `${where}: seção do prompt "${t}"; presentes: ${JSON.stringify(record.promptSections)}`).toBe(true);
  for (const t of exp.promptSections?.excludes ?? []) expect(matchesListCheck(record.promptSections ?? [], t), `${where}: seção do prompt "${t}" não deveria estar`).toBe(false);
  for (const k of exp.collectedKeys?.includes ?? []) expect(record.collectedKeys, `${where}: chave coletada`).toContain(k);
  for (const k of exp.collectedKeys?.excludes ?? []) expect(record.collectedKeys, `${where}: chave coletada`).not.toContain(k);
  if (exp.onboardingCompleted) expect(record.onboarding?.completed ?? [], `${where}: etapas do acolhimento`).toEqual(exp.onboardingCompleted);
  return exp.reserved ? Object.keys(exp.reserved).length : 0;
}
