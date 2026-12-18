import { describe, expect, it } from "vitest";

import { describeChange, diffAutomation, type AutomationSnapshot } from "./automation-change-diff";

const base: AutomationSnapshot = {
  name: "Boas-vindas",
  description: null,
  triggerType: "message_received",
  triggerConfig: { channelId: "c1", __rfPos: { x: 0, y: 0 } },
  active: true,
  allowManualRun: false,
  keepRunningOnAgentReply: false,
  steps: [
    { id: "s1", type: "send_whatsapp_message", config: { content: "Olá", nextStepId: "s2", __rfPos: { x: 1, y: 1 } } },
    { id: "s2", type: "webhook", config: { url: "https://a.example/x", headers: { Authorization: "Bearer abc" } } },
    { id: "s3", type: "finish", config: {} },
  ],
};

function edit(fn: (s: AutomationSnapshot) => void): AutomationSnapshot {
  const copy = structuredClone(base);
  fn(copy);
  return copy;
}

const texts = (after: AutomationSnapshot) => diffAutomation(base, after).map(describeChange);

describe("diffAutomation", () => {
  it("salvar sem mudar nada não é mudança (ordem de chaves e vazio não contam)", () => {
    const same = edit((s) => {
      s.triggerConfig = { __rfPos: { y: 0, x: 0 }, channelId: "c1", keyword: "", tags: null };
    });
    expect(diffAutomation(base, same)).toEqual([]);
  });

  it("arrastar blocos no desenho vira só 'layout'", () => {
    const moved = edit((s) => {
      (s.steps[0].config as Record<string, unknown>).__rfPos = { x: 900, y: 5 };
    });
    expect(diffAutomation(base, moved)).toEqual([{ kind: "layout" }]);
  });

  it("descreve nome, gatilho, passos e interruptores", () => {
    const after = edit((s) => {
      s.name = "Recepção";
      s.triggerConfig = { channelId: "c2" };
      s.allowManualRun = true;
      (s.steps[0].config as Record<string, unknown>).content = "Oi";
      s.steps[2] = { id: "s9", type: "add_tag", config: { tagName: "x" } };
    });
    expect(texts(after)).toEqual([
      "Renomeou de “Boas-vindas” para “Recepção”",
      "Liberou a execução manual pela conversa",
      "Alterou o gatilho: canal",
      "Removeu o passo 3 (Finalizar fluxo)",
      "Adicionou o passo 3 (Adicionar tag)",
      "Alterou o passo 1 (Mensagem WhatsApp): texto",
    ]);
  });

  it("inserir um passo no meio não acusa reordenação; trocar de lugar acusa", () => {
    const inserted = edit((s) => {
      s.steps.splice(1, 0, { id: "n", type: "delay", config: {} });
    });
    expect(diffAutomation(base, inserted)).toEqual([{ kind: "step_added", stepType: "delay", position: 2 }]);
    const swapped = edit((s) => {
      s.steps.reverse();
    });
    expect(diffAutomation(base, swapped)).toEqual([{ kind: "steps_reordered" }]);
  });

  it("cliente que salva sem os ids dos passos não vira 'removeu tudo'", () => {
    const regenerated = edit((s) => {
      s.steps = s.steps.map((st, i) => ({ ...st, id: `novo${i}` }));
    });
    expect(diffAutomation(base, regenerated)).toEqual([]);
  });

  it("nunca guarda conteúdo de passo nem de gatilho", () => {
    const after = edit((s) => {
      s.triggerConfig = { keyword: "segredo-no-gatilho" };
      s.description = "fale com a Maria 11 99999-8888";
      s.steps[0].config = { content: "Ligue para 11 98888-7777 maria@example.com" };
      s.steps[1].config = { url: "https://hook.example/?token=abc123", headers: { "X-Key": "k-999" } };
      s.steps.push({ id: "s4", type: "send_email", config: { to: "joao@example.com", body: "CPF 123" } });
    });
    const stored = JSON.stringify(diffAutomation(base, after));
    for (const leak of ["segredo", "Maria", "99999", "98888", "example", "abc123", "k-999", "CPF", "Bearer", "Olá"]) {
      expect(stored).not.toContain(leak);
    }
    expect(stored).toContain("headers");
  });

  it("limita o tamanho do registro", () => {
    const after = edit((s) => {
      for (let i = 0; i < 100; i++) s.steps.push({ id: `x${i}`, type: "delay", config: {} });
    });
    const changes = diffAutomation(base, after);
    expect(changes).toHaveLength(61);
    expect(changes.at(-1)).toEqual({ kind: "more", count: 40 });
  });
});
