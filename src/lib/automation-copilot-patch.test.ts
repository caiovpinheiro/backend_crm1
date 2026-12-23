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

  it.each(["receivedGotoStepId", "encerrarStepId", "devolverStepId"])(
    "esvazia %s do protocolo de encerramento quando o passo de destino sai",
    (key) => {
      const outputs = { receivedGotoStepId: "fica", encerrarStepId: "fica", devolverStepId: "fica" };
      const [closing] = applyCopilotPatch(
        [
          { id: "cp", type: "closing_protocol", config: { ...outputs, [key]: "sai" } },
          { id: "fica", type: "finish", config: {} },
          { id: "sai", type: "finish", config: {} },
        ],
        { summary: "", reasoning: "", ops: [{ op: "remove_step", stepId: "sai" }] },
      );
      expect(closing.config).toEqual({ ...outputs, [key]: "" });
    },
  );

  it("esvazia só o item da lista do WhatsApp que levava ao passo removido", () => {
    const [list] = applyCopilotPatch(
      [
        {
          id: "lista",
          type: "send_whatsapp_list",
          config: {
            rows: [
              { id: "1", title: "A", gotoStepId: "sai" },
              { id: "2", title: "B", gotoStepId: "fica" },
            ],
          },
        },
        { id: "fica", type: "finish", config: {} },
        { id: "sai", type: "finish", config: {} },
      ],
      { summary: "", reasoning: "", ops: [{ op: "remove_step", stepId: "sai" }] },
    );
    expect(list.config.rows).toEqual([
      { id: "1", title: "A", gotoStepId: "" },
      { id: "2", title: "B", gotoStepId: "fica" },
    ]);
  });
});
