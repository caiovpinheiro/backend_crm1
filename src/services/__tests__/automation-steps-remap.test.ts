import { describe, expect, it } from "vitest";

import { prepareStepsForReplace } from "@/services/automations";

describe("prepareStepsForReplace", () => {
  it("as saídas do Aguardar documento acompanham a troca de id repetido", () => {
    const [doc, received, text, timeout] = prepareStepsForReplace(
      [
        {
          id: "doc",
          type: "wait_for_document",
          config: { documentGotoStepId: "d", textGotoStepId: "t", timeoutGotoStepId: "o" },
        },
        { id: "d", type: "finish", config: {} },
        { id: "t", type: "finish", config: {} },
        { id: "o", type: "finish", config: {} },
      ],
      new Set(["d", "t", "o"]),
    );

    expect([received.id, text.id, timeout.id]).not.toEqual(["d", "t", "o"]);
    expect(doc.config).toEqual({
      documentGotoStepId: received.id,
      textGotoStepId: text.id,
      timeoutGotoStepId: timeout.id,
    });
  });
});
