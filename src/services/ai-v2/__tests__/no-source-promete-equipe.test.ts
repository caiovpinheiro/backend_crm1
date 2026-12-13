import { describe, expect, it } from "vitest";

import type { V2AgentConfig, V2CRMContext, V2LLMOutput } from "@/lib/ai-v2/types";
import { applyNoSourceGuard } from "../no-source";

const out = (reply: string): V2LLMOutput =>
  ({ reply, confirmed: null, handoff: false, concluded: false, outOfScope: false, sentiment: "neutral", collected: {}, reason: "", actions: [] }) as V2LLMOutput;
const ctx = { contact: { Nome: "Ana" }, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } } as unknown as V2CRMContext;
const cfg = (message: string, destination = true) =>
  ({
    handoff: { message: "Vou transferir.", ...(destination ? { defaultDestination: { type: "department" } } : {}) },
    fallback: { noSource: { message } },
    themes: [],
  }) as unknown as V2AgentConfig;
const nothing = { searched: true, found: 0 };
const run = (config: V2AgentConfig, reply: string) => {
  const o = out(reply);
  const r = applyNoSourceGuard({ config, output: o, context: ctx, toolCalls: [], queriedEmpty: false, prefetch: nothing });
  return { r, o };
};

describe("guarda 'sem material': a frase que promete equipe transfere de verdade", () => {
  it("com destino: handoff=true com o aviso configurado", () => {
    const { r, o } = run(cfg("Vou verificar com a equipe e te retorno por aqui."), "A instalação leva 2 dias.");
    expect(r).toEqual({ applied: true, handoff: true });
    expect(o.handoff).toBe(true);
    expect(o.reply).toBe("Vou transferir.");
    expect(o.actions).toEqual([{ type: "handoff" }]);
  });

  it("sem destino: não promete equipe, sai a frase padrão sem handoff", () => {
    const { r, o } = run(cfg("Vou verificar com a equipe e te retorno por aqui.", false), "A instalação leva 2 dias.");
    expect(r).toEqual({ applied: true, handoff: false });
    expect(o.reply).not.toMatch(/equipe/);
  });

  it("frase que não promete equipe segue como estava", () => {
    const { r, o } = run(cfg("Vou confirmar isso e te retorno por aqui."), "A instalação leva 2 dias.");
    expect(r).toEqual({ applied: true, handoff: false });
    expect(o.reply).toBe("Vou confirmar isso e te retorno por aqui.");
  });
});
