import { describe, expect, it } from "vitest";

import { applyCopilotPatch } from "./automation-copilot-patch";

describe("applyCopilotPatch: remove_step", () => {
  it.each(["documentGotoStepId", "textGotoStepId", "timeoutGotoStepId"])(
    "esvazia %s do Aguardar documento quando o passo de destino sai",
    (key) => {
      const outputs = { documentGotoStepId: "fica", textGotoStepId: "fica", timeoutGotoStepId: "fica" };
      const [doc] = applyCopilotPatch(
        [
          { id: "doc", type: "wait_for_document", config: { ...outputs, [key]: "sai" } },
          { id: "fica", type: "finish", config: {} },
          { id: "sai", type: "finish", config: {} },
        ],
        { summary: "", reasoning: "", ops: [{ op: "remove_step", stepId: "sai" }] },
      );
      expect(doc.config).toEqual({ ...outputs, [key]: "" });
    },
  );
});
