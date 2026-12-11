import { describe, expect, it } from "vitest";

import type { V2Action, V2AgentConfig } from "@/lib/ai-v2/types";
import { isExplicitResolution, keepOpenOnNewRequest } from "../closure";

describe("isExplicitResolution — o cliente disse que acabou", () => {
  it("confirmação de leitura não é resolução", () => {
    for (const t of ["Ok", "certo", "beleza", "👍", "entendi", "obrigado"]) expect(isExplicitResolution(t)).toBe(false);
  });

  it("resolução com palavras", () => {
    for (const t of ["Resolvido, obrigada!", "não preciso de mais nada", "era só isso", "pode encerrar", "consegui, valeu"]) {
      expect(isExplicitResolution(t)).toBe(true);
    }
  });

  it("negação não conta", () => {
    expect(isExplicitResolution("não consegui")).toBe(false);
    expect(isExplicitResolution("não funcionou")).toBe(false);
  });
});

describe("keepOpenOnNewRequest — pedido para parar não é pedido novo", () => {
  const config = {} as V2AgentConfig;
  const close = { type: "close_conversation" } as unknown as V2Action;
  const out = () => ({ concluded: true, actions: [close] as V2Action[] });

  it("pedido para parar com concluded=true: o encerramento é mantido", () => {
    const o = out();
    expect(keepOpenOnNewRequest(config, "não quero mais, para de mandar mensagem?", o)).toBe(false);
    expect(o.concluded).toBe(true);
    expect(o.actions).toEqual([close]);
  });

  it("termos próprios da config (optOutTerms) também valem", () => {
    const o = out();
    const cfg = { autoSend: { optOutTerms: ["chega de recado"] } } as unknown as V2AgentConfig;
    expect(keepOpenOnNewRequest(cfg, "chega de recado, ok?", o)).toBe(false);
    expect(o.concluded).toBe(true);
  });

  it("pergunta de verdade com concluded=true: segue aberto como antes", () => {
    const o = out();
    expect(keepOpenOnNewRequest(config, "Qual o valor do plano mensal?", o)).toBe(true);
    expect(o.concluded).toBe(false);
    expect(o.actions).toEqual([]);
  });
});
