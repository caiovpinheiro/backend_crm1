import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(async (_a: { data: Record<string, unknown> }) => ({ id: "log-1" })),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    aISimpleTurnLog: { create: mocks.create },
    aIAgentConfig: { findFirst: vi.fn(async () => null) },
  },
}));
vi.mock("../ensure-schema", () => ({ ensureV2AgentSchema: vi.fn(async () => undefined) }));
vi.mock("../model-catalog", () => ({ estimateCostForOrg: vi.fn(async () => 0) }));

import { logV2Turn } from "../log";
import { noteV2Fact, runWithV2Trace } from "../trace";
import {
  classifyLlmError,
  isLimitTurnError,
  isSendFailureReason,
  isSkipTurnError,
  noteTurnError,
  peekTurnError,
  resolveTurnErrorCode,
  toolErrorCode,
} from "../turn-error";

const base = {
  organizationId: "org-1",
  conversationId: "conv-1",
  agentId: "agent-1",
  inboundText: "oi",
  crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } } as never,
  prompt: "",
  executedActions: [],
  discardedActions: [],
  handoff: false,
  latencyMs: 1,
  inputTokens: 0,
  outputTokens: 0,
  owner: "agente" as const,
  stage: "active" as const,
};

describe("classifyLlmError", () => {
  it("prazo estourado vira llm_timeout (nome, código ou mensagem)", () => {
    expect(classifyLlmError(Object.assign(new Error("x"), { name: "TimeoutError" }))).toBe("llm_timeout");
    expect(classifyLlmError(Object.assign(new Error("x"), { name: "AbortError" }))).toBe("llm_timeout");
    expect(classifyLlmError(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBe("llm_timeout");
    expect(classifyLlmError(new Error("Request timed out"))).toBe("llm_timeout");
    expect(classifyLlmError(new Error("tempo esgotado (60 s)"))).toBe("llm_timeout");
  });
  it("qualquer outra falha vira llm_error", () => {
    expect(classifyLlmError(new Error("429 rate limit"))).toBe("llm_error");
    expect(classifyLlmError("falhou")).toBe("llm_error");
    expect(classifyLlmError(undefined)).toBe("llm_error");
  });
});

describe("toolErrorCode", () => {
  it("ferramenta comum: tool_error:<nome>; base de conhecimento: kb_error", () => {
    expect(toolErrorCode("search_products")).toBe("tool_error:search_products");
    expect(toolErrorCode("knowledge_search")).toBe("kb_error");
  });
  it("nome fora do padrão não entra no código", () => {
    expect(toolErrorCode("Maria Silva 5511999999999")).toBe("tool_error:unknown");
  });
});

describe("noteTurnError / resolveTurnErrorCode", () => {
  it("o primeiro erro do turno vale (causa, não consequência)", async () => {
    const code = await runWithV2Trace(async () => {
      noteTurnError("tool_error:search_products");
      noteTurnError("llm_error");
      return peekTurnError();
    });
    expect(code).toBe("tool_error:search_products");
  });

  it("código fora da lista fechada é ignorado", async () => {
    const code = await runWithV2Trace(async () => {
      noteTurnError("Erro: cliente 123.456.789-09 não encontrado");
      return peekTurnError();
    });
    expect(code).toBeUndefined();
  });

  it("texto livre do motor vira código engine_*", () => {
    expect(resolveTurnErrorCode({ error: "Agent inactive" })).toBe("engine_agent_inactive");
    expect(resolveTurnErrorCode({ error: "AI attendance disabled" })).toBe("engine_ai_disabled");
    expect(resolveTurnErrorCode({ error: "Phone number not in allowed test list" })).toBe("engine_phone_not_allowed");
    expect(resolveTurnErrorCode({ error: "Turno retomado por outro processo (passou do teto de tempo)" })).toBe("turn_resumed");
    expect(resolveTurnErrorCode({ error: "qualquer coisa com 529.982.247-25" })).toBe("engine_no_response");
  });

  it("causa de transferência por erro ou limite vira código quando ninguém anotou outro", () => {
    expect(resolveTurnErrorCode({ facts: { handoffCause: "error" } })).toBe("llm_error");
    expect(resolveTurnErrorCode({ facts: { handoffCause: "cost_cap" } })).toBe("limit_tokens");
    expect(resolveTurnErrorCode({ facts: { handoffCause: "limit" } })).toBe("limit_turns");
    expect(resolveTurnErrorCode({ facts: { handoffCause: "human_request" } })).toBeNull();
    expect(resolveTurnErrorCode({ facts: {} })).toBeNull();
  });

  it("o erro anotado vence a causa de transferência", () => {
    expect(resolveTurnErrorCode({ facts: { turnError: "llm_timeout", handoffCause: "error" } })).toBe("llm_timeout");
  });

  it("classificadores", () => {
    expect(isLimitTurnError("limit_tokens")).toBe(true);
    expect(isLimitTurnError("llm_error")).toBe(false);
    expect(isSkipTurnError("engine_agent_inactive")).toBe(true);
    expect(isSkipTurnError("engine_no_response")).toBe(false);
    expect(isSendFailureReason("channel_not_connected")).toBe(true);
    expect(isSendFailureReason("near_duplicate")).toBe(false);
  });
});

describe("logV2Turn grava só o código em error", () => {
  beforeEach(() => mocks.create.mockClear());
  const written = () => mocks.create.mock.calls.at(-1)![0].data.error;

  it("sem erro: coluna vazia (comportamento de antes)", async () => {
    await runWithV2Trace(() => logV2Turn(base));
    expect(written()).toBeNull();
  });

  it("falha do modelo anotada no turno: llm_timeout", async () => {
    await runWithV2Trace(async () => {
      noteTurnError("llm_timeout");
      noteV2Fact("handoffCause", "error", { keepFirst: true });
      await logV2Turn({ ...base, handoff: true });
    });
    expect(written()).toBe("llm_timeout");
  });

  it("falha de ferramenta: tool_error:<nome>, mesmo com o turno respondido", async () => {
    await runWithV2Trace(async () => {
      noteTurnError(toolErrorCode("search_crm_records"));
      await logV2Turn({ ...base, reply: "Pode me dar mais detalhes?" });
    });
    expect(written()).toBe("tool_error:search_crm_records");
  });

  it("falha da base e do envio", async () => {
    await runWithV2Trace(async () => {
      noteTurnError("kb_error");
      await logV2Turn(base);
    });
    expect(written()).toBe("kb_error");
    await runWithV2Trace(async () => {
      noteTurnError("send_failed");
      await logV2Turn(base);
    });
    expect(written()).toBe("send_failed");
  });

  it("limites: tokens e trocas, só quando o turno transferiu por eles", async () => {
    await runWithV2Trace(async () => {
      noteV2Fact("handoffCause", "cost_cap", { keepFirst: true });
      await logV2Turn({ ...base, handoff: true });
    });
    expect(written()).toBe("limit_tokens");
    await runWithV2Trace(async () => {
      noteV2Fact("handoffCause", "limit", { keepFirst: true });
      await logV2Turn({ ...base, handoff: true });
    });
    expect(written()).toBe("limit_turns");
    // Sem transferência a causa é descartada e não vira erro.
    await runWithV2Trace(async () => {
      noteV2Fact("handoffCause", "limit", { keepFirst: true });
      await logV2Turn({ ...base, handoff: false });
    });
    expect(written()).toBeNull();
  });

  it("texto do motor ou da exceção nunca é gravado", async () => {
    await runWithV2Trace(() => logV2Turn({ ...base, error: "Falha com o cliente 529.982.247-25 (cliente@exemplo.com)" }));
    expect(written()).toBe("engine_no_response");
    await runWithV2Trace(() => logV2Turn({ ...base, error: "Agent inactive" }));
    expect(written()).toBe("engine_agent_inactive");
  });
});

describe("noteAuxDegraded", () => {
  it("guarda passo, código e prazo no fato e não vira erro do turno", async () => {
    const { runWithV2Trace, takeV2Facts } = await import("../trace");
    const { noteAuxDegraded, peekTurnError } = await import("../turn-error");
    const out = await runWithV2Trace(async () => {
      noteAuxDegraded("query_rewrite", "rewrite_timeout", { timeoutMs: 3500 });
      noteAuxDegraded("query_rewrite", "texto livre do cliente");
      return { facts: takeV2Facts(), err: peekTurnError() };
    });
    expect(out.facts?.auxDegraded).toEqual([{ step: "query_rewrite", code: "rewrite_timeout", timeoutMs: 3500 }]);
    expect(out.err).toBeUndefined();
  });
});

describe("noteAuxFailure", () => {
  it("classifica por formato do erro e não guarda o texto da exceção", async () => {
    const { runWithV2Trace, takeV2Facts } = await import("../trace");
    const { noteAuxFailure } = await import("../turn-error");
    const facts = await runWithV2Trace(async () => {
      noteAuxFailure("theme_select", new Error("tempo esgotado (4 s)"));
      noteAuxFailure("tabulation_choice", new Error("no credits para cliente@exemplo.com"));
      noteAuxFailure("summary", new Error("falhou"));
      noteAuxFailure("message_adapt", "timeout");
      return takeV2Facts();
    });
    expect(facts?.auxDegraded).toEqual([
      { step: "theme_select", code: "llm_timeout" },
      { step: "tabulation_choice", code: "llm_error" },
      { step: "summary", code: "llm_error" },
      { step: "message_adapt", code: "llm_timeout" },
    ]);
    expect(JSON.stringify(facts)).not.toContain("exemplo");
  });

  it("fora do turno não faz nada", async () => {
    const { noteAuxFailure } = await import("../turn-error");
    expect(() => noteAuxFailure("summary", new Error("x"))).not.toThrow();
  });
});
