import { describe, expect, it } from "vitest";

import { FOLLOW_UP_MIN_AFTER_MINUTES, fullAgentPreset, v2AgentConfigSchema } from "../config";

const withSteps = (afters: number[], endAfter?: number) => {
  const c = JSON.parse(JSON.stringify(fullAgentPreset()));
  c.followUpSequences = [{
    id: "seq-1",
    name: "Sem resposta",
    dealStages: ["st-1"],
    steps: afters.map((after) => ({ after, mode: "generated" })),
    ...(endAfter === undefined ? {} : { onEnd: { action: "add_tag", tag: "sem retorno", after: endAfter } }),
  }];
  return c;
};
const sequences = (out: unknown) => (out as { followUpSequences: { steps: { after: number }[]; onEnd?: { after?: number } }[] }).followUpSequences;

describe("prazo do follow-up é escolha de quem configura o agente", () => {
  it("aceita qualquer prazo a partir de 1 minuto, do jeito que foi escrito", () => {
    const r = v2AgentConfigSchema.safeParse(withSteps([1, 5, 10, 20, 100], 3));
    expect(r.success).toBe(true);
    const [seq] = sequences((r as { data: unknown }).data);
    expect(seq.steps.map((s) => s.after)).toEqual([1, 5, 10, 20, 100]);
    expect(seq.onEnd?.after).toBe(3);
    expect(FOLLOW_UP_MIN_AFTER_MINUTES).toBe(1);
  });

  it("prazo quebrado ou acima de 30 dias continua recusado", () => {
    expect(v2AgentConfigSchema.safeParse(withSteps([2.5])).success).toBe(false);
    expect(v2AgentConfigSchema.safeParse(withSteps([60 * 24 * 30 + 1])).success).toBe(false);
  });

  it("prazo zero ou negativo não vira passo", () => {
    const r = v2AgentConfigSchema.safeParse(withSteps([0, -5, 15]));
    expect(r.success).toBe(true);
    expect(sequences((r as { data: unknown }).data)[0].steps.map((s) => s.after)).toEqual([15]);
  });
});
