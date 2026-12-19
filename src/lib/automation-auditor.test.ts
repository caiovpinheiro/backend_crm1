import { describe, expect, it } from "vitest";

import { auditAutomation, getStepOutgoing, type StepLike } from "./automation-auditor";

const audit = (steps: StepLike[]) =>
  auditAutomation({ id: "a1", name: "Documentos", triggerType: "message_received", active: true, steps }).issues;

const waitDoc = (config: Record<string, unknown>): StepLike => ({
  id: "doc",
  type: "wait_for_document",
  config: { timeoutMs: 60_000, ...config },
});
const tag = (id: string, nextStepId = "__none__"): StepLike => ({
  id,
  type: "add_tag",
  config: { tagName: "x", nextStepId },
});

describe("auditor: wait_for_document", () => {
  it("as três saídas contam como caminho: nada depois do passo fica inalcançável", () => {
    const steps = [
      waitDoc({ documentGotoStepId: "d", textGotoStepId: "t", timeoutGotoStepId: "o" }),
      tag("d"),
      tag("t"),
      tag("o"),
      tag("ilha"),
    ];
    const unreachable = audit(steps).filter((i) => i.code === "unreachable_step");
    expect(unreachable.map((i) => i.stepId)).toEqual(["ilha"]);
  });

  it.each(["documentGotoStepId", "textGotoStepId", "timeoutGotoStepId"])(
    "%s para passo que não existe é caminho quebrado",
    (key) => {
      const broken = audit([waitDoc({ [key]: "sumiu" })]).filter((i) => i.code === "broken_reference");
      expect(broken).toEqual([
        expect.objectContaining({ severity: "error", stepId: "doc", relatedStepIds: ["sumiu"] }),
      ]);
    },
  );

  it("fim explícito e saída vazia não são caminho; nextStepId é ignorado, como no motor", () => {
    const step = waitDoc({ documentGotoStepId: "__none__", textGotoStepId: "", nextStepId: "x" });
    expect(getStepOutgoing(step).local).toEqual([]);
  });

  it("volta que passa pelo passo não é laço sem pausa", () => {
    const loops = (steps: StepLike[]) => audit(steps).filter((i) => i.code === "tight_loop");
    expect(loops([waitDoc({ textGotoStepId: "t" }), tag("t", "doc")])).toEqual([]);
    expect(loops([tag("a", "t"), tag("t", "a")])).toHaveLength(1);
  });
});
