import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    aiInboundSkip: { create: mocks.create },
    conversation: { findUnique: mocks.findUnique },
  },
}));

import { engineSkipReason, persistAiInboundSkip, recordAiInboundSkip } from "../inbound-skip";

beforeEach(() => {
  mocks.create.mockReset();
  mocks.findUnique.mockReset();
});

describe("persistAiInboundSkip", () => {
  it("grava só códigos e ids", async () => {
    mocks.create.mockResolvedValue({});
    await persistAiInboundSkip({
      organizationId: "org1",
      conversationId: "c1",
      contactId: "k1",
      messageId: "m1",
      reason: "no_text",
      detail: { messageType: "image", n: 2, ok: true, nada: null, ausente: undefined },
    });
    expect(mocks.create).toHaveBeenCalledWith({
      data: {
        organizationId: "org1",
        conversationId: "c1",
        contactId: "k1",
        messageId: "m1",
        reason: "no_text",
        detail: { messageType: "image", n: 2, ok: true, nada: null },
      },
    });
  });

  it("resolve a organização pela conversa quando ausente", async () => {
    mocks.findUnique.mockResolvedValue({ organizationId: "orgX" });
    mocks.create.mockResolvedValue({});
    await persistAiInboundSkip({ conversationId: "c1", reason: "first_attendance_skip_allowlist" });
    expect(mocks.create.mock.calls[0][0].data.organizationId).toBe("orgX");
    expect(mocks.create.mock.calls[0][0].data.detail).toBeUndefined();
  });

  it("não grava se a conversa não existe", async () => {
    mocks.findUnique.mockResolvedValue(null);
    await persistAiInboundSkip({ conversationId: "c1", reason: "x" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("tabela inexistente ou falha de banco nunca lança", async () => {
    mocks.create.mockRejectedValue(new Error('relation "ai_inbound_skips" does not exist'));
    await expect(persistAiInboundSkip({ organizationId: "o", conversationId: "c", reason: "x" })).resolves.toBeUndefined();
    expect(() => recordAiInboundSkip({ organizationId: "o", conversationId: "c", reason: "x" })).not.toThrow();
  });
});

describe("engineSkipReason", () => {
  it("mapeia as saídas antecipadas do motor para códigos", () => {
    expect(engineSkipReason("No v2 agent assigned")).toBe("engine_no_v2_agent");
    expect(engineSkipReason("Agent inactive")).toBe("engine_agent_inactive");
    expect(engineSkipReason("AI attendance disabled")).toBe("engine_ai_disabled");
    expect(engineSkipReason("Phone number not in allowed test list")).toBe("engine_phone_not_allowed");
    expect(engineSkipReason("Conversation not found")).toBe("engine_conversation_not_found");
    expect(engineSkipReason("outra")).toBe("engine_no_response");
  });
});

describe("logs de entrada sem dado pessoal", () => {
  const files = [
    "src/lib/meta-webhook/handler.ts",
    "src/workers/baileys/message-handler.ts",
    "src/services/automation-executor.ts",
  ];
  it.each(files)("%s não loga nome nem trecho de mensagem", (f) => {
    const src = readFileSync(f, "utf8");
    expect(src).not.toMatch(/log\.\w+\(`Mensagem de \$\{contact\.name\}/);
    expect(src).not.toMatch(/log\.\w+\([^\n]*parsed\.text\.substring/);
    expect(src).not.toMatch(/log\.debug\(`Enviando WhatsApp[^\n]*destino=/);
    expect(src).not.toMatch(/log\.debug\(`Pergunta ao contato[^\n]*slice/);
    expect(src).not.toMatch(/log\.debug\(`Avatar atualizado: \$\{contact\.name\}/);
  });
});
