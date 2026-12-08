/**
 * Clonar templates entre canais com botão FLOW: o flow da WABA de origem não
 * existe no destino (Meta 2388141). O clone leva/reaproveita o flow e troca o
 * flow_id do botão.
 */
import { describe, expect, it, vi } from "vitest";

import type { MetaWhatsAppClient } from "@/lib/meta-whatsapp/client";
import { cloneMessageTemplatesBetweenClients } from "@/lib/meta-whatsapp/clone-message-templates";

const flowTemplate = (name: string, flowId: string) => ({
  name,
  language: "pt_BR",
  category: "MARKETING",
  components: [
    { type: "BODY", text: "Preencha o formulário abaixo" },
    {
      type: "BUTTONS",
      buttons: [{ type: "FLOW", text: "Clique aqui", flow_id: flowId, flow_action: "navigate", navigate_screen: "INSCRICAO" }],
    },
  ],
});

function clients(opts: { targetFlows?: Array<{ id: string; name: string; status: string }> } = {}) {
  const source = {
    wabaId: "W1",
    listMessageTemplates: vi.fn(async () => ({
      data: [
        flowTemplate("flow1_grad", "SRC1"),
        flowTemplate("flow2grad", "SRC1"),
        flowTemplate("flow_enem", "SRC2"),
        { name: "boas_vindas", language: "pt_BR", category: "UTILITY", components: [{ type: "BODY", text: "Oi" }] },
      ],
    })),
    getFlowById: vi.fn(async (id: string) => ({
      id,
      name: id === "SRC1" ? "Inscrição" : "Notas ENEM",
      status: "PUBLISHED",
      categories: ["LEAD_GENERATION"],
    })),
    downloadFlowJson: vi.fn(async (id: string) => ({ version: "7.2", screens: [{ id }] })),
  };
  let n = 0;
  const target = {
    wabaId: "W2",
    listMessageTemplates: vi.fn(async () => ({ data: [] })),
    listAllFlows: vi.fn(async () => ({ data: opts.targetFlows ?? [] })),
    createFlow: vi.fn(async () => ({ id: `NEW${++n}`, success: true, validation_errors: [] })),
    publishFlow: vi.fn(async () => ({ success: true })),
    createMessageTemplate: vi.fn(async (p: { name: string }) => ({ id: `T_${p.name}` })),
  };
  return { source, target };
}

const run = (c: ReturnType<typeof clients>) =>
  cloneMessageTemplatesBetweenClients({
    source: c.source as unknown as MetaWhatsAppClient,
    target: c.target as unknown as MetaWhatsAppClient,
  });

const flowIdSent = (c: ReturnType<typeof clients>, name: string) => {
  const call = c.target.createMessageTemplate.mock.calls.find(([p]) => p.name === name)![0] as unknown as {
    components: Array<{ type: string; buttons?: Array<{ flow_id: string }> }>;
  };
  return call.components.find((x) => x.type === "BUTTONS")!.buttons![0]!.flow_id;
};

describe("clone de templates com botão FLOW", () => {
  it("cria o flow no destino (1× por flow) e troca o flow_id do botão", async () => {
    const c = clients();
    const r = await run(c);
    expect(r.failed).toEqual([]);
    expect(r.created.map((x) => x.name)).toEqual(["flow1_grad", "flow2grad", "flow_enem", "boas_vindas"]);
    expect(c.target.createFlow).toHaveBeenCalledTimes(2);
    expect(c.target.createFlow).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Inscrição", categories: ["LEAD_GENERATION"], publish: true }),
    );
    expect(flowIdSent(c, "flow1_grad")).toBe("NEW1");
    expect(flowIdSent(c, "flow2grad")).toBe("NEW1");
    expect(flowIdSent(c, "flow_enem")).toBe("NEW2");
  });

  it("reaproveita flow publicado com o mesmo nome e publica o que está em rascunho", async () => {
    const c = clients({
      targetFlows: [
        { id: "DST_PUB", name: "Inscrição", status: "PUBLISHED" },
        { id: "DST_DRAFT", name: "Notas ENEM", status: "DRAFT" },
      ],
    });
    const r = await run(c);
    expect(r.failed).toEqual([]);
    expect(c.target.createFlow).not.toHaveBeenCalled();
    expect(c.target.publishFlow).toHaveBeenCalledWith("DST_DRAFT");
    expect(flowIdSent(c, "flow1_grad")).toBe("DST_PUB");
    expect(flowIdSent(c, "flow_enem")).toBe("DST_DRAFT");
  });

  it("falha ao levar o flow vira erro claro só nos templates daquele flow", async () => {
    const c = clients();
    c.source.downloadFlowJson.mockImplementation(async (id: string) => {
      if (id === "SRC2") throw new Error("FLOW_JSON indisponível");
      return { version: "7.2", screens: [] };
    });
    const r = await run(c);
    expect(r.failed).toEqual([
      {
        name: "flow_enem",
        language: "pt_BR",
        error: "não foi possível levar o flow SRC2 para o canal de destino: FLOW_JSON indisponível",
      },
    ]);
    expect(r.created.map((x) => x.name)).toEqual(["flow1_grad", "flow2grad", "boas_vindas"]);
  });
});
