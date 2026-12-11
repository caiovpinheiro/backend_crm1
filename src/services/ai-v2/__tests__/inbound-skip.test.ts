import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  findUnique: vi.fn(),
  findFirst: vi.fn(),
  agentFindFirst: vi.fn(),
  silentOn: vi.fn(),
}));

vi.mock("@/services/automation-silent-release-config", () => ({ isSilentReleaseEnabled: mocks.silentOn }));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    aiInboundSkip: { create: mocks.create, findFirst: mocks.findFirst },
    aIAgentConfig: { findFirst: mocks.agentFindFirst },
    conversation: { findUnique: mocks.findUnique },
  },
}));

import { engineSkipReason, persistAiInboundSkip, recordAiInboundSkip, resetAiInboundSkipCaches } from "../inbound-skip";

beforeEach(() => {
  mocks.create.mockReset();
  mocks.findUnique.mockReset();
  mocks.findFirst.mockReset();
  mocks.agentFindFirst.mockReset();
  mocks.silentOn.mockReset();
  mocks.silentOn.mockResolvedValue(false);
  mocks.findFirst.mockResolvedValue(null);
  mocks.agentFindFirst.mockResolvedValue({ id: "a1" });
  resetAiInboundSkipCaches();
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

  it("conversa atribuída a pessoa não grava nenhuma linha", async () => {
    mocks.findUnique.mockResolvedValue({ organizationId: "o", assignedTo: { type: "HUMAN" } });
    for (const reason of ["first_attendance_skip_idle_inbound", "idle_inbound", "allowlist", "no_v2_agent"]) {
      await persistAiInboundSkip({ organizationId: "o", conversationId: "c1", messageId: `m-${reason}`, reason });
    }
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("1 linha por mensagem, mesmo vindo de camadas diferentes", async () => {
    mocks.findUnique.mockResolvedValue({ organizationId: "o", assignedTo: null });
    mocks.create.mockResolvedValue({});
    await persistAiInboundSkip({ organizationId: "o", conversationId: "c1", messageId: "m1", reason: "first_attendance_skip_allowlist" });
    await persistAiInboundSkip({ organizationId: "o", conversationId: "c1", messageId: "m1", reason: "allowlist" });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await persistAiInboundSkip({ organizationId: "o", conversationId: "c1", messageId: "m2", reason: "allowlist" });
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it("outro processo já gravou a mensagem: não duplica", async () => {
    mocks.findUnique.mockResolvedValue({ organizationId: "o", assignedTo: null });
    mocks.findFirst.mockResolvedValue({ id: "x" });
    await persistAiInboundSkip({ organizationId: "o", conversationId: "c1", messageId: "m1", reason: "allowlist" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("org sem agente de IA ativo não grava; a consulta usa cache curto", async () => {
    mocks.findUnique.mockResolvedValue({ organizationId: "o", assignedTo: null });
    mocks.agentFindFirst.mockResolvedValue(null);
    await persistAiInboundSkip({ organizationId: "o", conversationId: "c1", messageId: "m1", reason: "x" });
    await persistAiInboundSkip({ organizationId: "o", conversationId: "c1", messageId: "m2", reason: "x" });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.agentFindFirst).toHaveBeenCalledTimes(1);
    expect(mocks.agentFindFirst.mock.calls[0][0].where).toEqual({ organizationId: "o", active: true });
  });

  it("alwaysRecord sem agente de IA: grava só se a soltura está ligada na org, e nunca em conversa de pessoa", async () => {
    mocks.agentFindFirst.mockResolvedValue(null);
    mocks.findUnique.mockResolvedValue({ organizationId: "o", assignedTo: null });
    const input = { organizationId: "o", reason: "automation_consumed_silent", alwaysRecord: true };
    // chave no padrão (desligada): igual ao principal, nenhuma linha
    await persistAiInboundSkip({ ...input, conversationId: "c0", messageId: "m0" });
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.silentOn.mockResolvedValue(true);
    await persistAiInboundSkip({ ...input, conversationId: "c1", messageId: "m1" });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    mocks.findUnique.mockResolvedValue({ organizationId: "o", assignedTo: { type: "HUMAN" } });
    await persistAiInboundSkip({ ...input, conversationId: "c2", messageId: "m2" });
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("org com agente de IA grava sem consultar a chave (comportamento do principal)", async () => {
    mocks.findUnique.mockResolvedValue({ organizationId: "o", assignedTo: null });
    await persistAiInboundSkip({ organizationId: "o", conversationId: "c1", messageId: "m1", reason: "automation_consumed_silent", alwaysRecord: true });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.silentOn).not.toHaveBeenCalled();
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

/**
 * Devolve as chamadas `log.*(...)` que interpolam ou passam dado pessoal
 * (telefone, jid, e-mail, nome do contato, texto de mensagem). Booleanos
 * (`!!x`), tamanhos (`x.length`) e `maskPhone(...)` são permitidos.
 */
function forbiddenLogCalls(src: string): string[] {
  const out: string[] = [];
  const re = /\blog\.(trace|debug|info|warn|error)\(/g;
  const forbidden =
    /\b(phone|oldPhone|newPhone|normalizedOld|jid|to|email|recipient|contactName|userMessage|messageContent|text|content|body|subject|contact\.name|parsed\.text)\b|\b(?:contact|rt\.contact|ctx\.contact|conv\.contact)\b(?!\??\.(?:id|Id)\b)/;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (depth && i < src.length) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") depth--;
      i++;
    }
    const call = src.slice(m.index, i);
    const code = call
      .replace(/maskPhone\([^)]*\)/g, "")
      .replace(/!{1,2}\s*[\w.?]+/g, "")
      .replace(/[\w.?]+\s+\?\s/g, " ")
      .replace(/Boolean\([^)]*\)/g, "")
      .replace(/(?:\w+\([^()]*\)|[\w.?]+)\.length\b/g, "")
      .replace(/`(?:[^`\\]|\\.)*`/g, (t) => (t.match(/\$\{[^}]*\}/g) ?? []).join(" "))
      .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""')
      .replace(/([{,]\s*)\w+\s*:(?!:)/g, "$1 ");
    if (forbidden.test(code)) {
      const line = src.slice(0, m.index).split("\n").length;
      out.push(`${line}: ${call.split("\n")[0]!.trim()}`);
    }
  }
  return out;
}

describe("logs de entrada sem dado pessoal", () => {
  const files = [
    "src/lib/meta-webhook/handler.ts",
    "src/lib/meta-webhook/messaging-handler.ts",
    "src/workers/baileys/message-handler.ts",
    "src/lib/webchat/inbound.ts",
    "src/services/automation-executor.ts",
    "src/services/automation-context.ts",
    "src/services/ai-v2/first-attendance.ts",
    "src/services/ai-v2/inbound-skip.ts",
    "src/services/ai/turn-manager.ts",
    "src/services/post-close-return.ts",
  ];
  it.each(files)("%s não loga telefone, jid, e-mail, nome nem texto", (f) => {
    expect(forbiddenLogCalls(readFileSync(f, "utf8"))).toEqual([]);
  });

  it("o detector barra linhas proibidas (prova de que o teste falha)", () => {
    const bad = [
      "log.info(`Troca: ${oldPhone} → ${newPhone}`);",
      "log.debug(`foto de ${jid}`);",
      "log.debug({ to }, 'envio');",
      "log.warn(`já existe para ${input.email}`);",
      "log.info(`Mensagem de ${contact.name}`);",
      "log.debug({ jid }, 'x');",
      "log.info({ text: parsed.text }, 'x');",
      "log.info({ who: ok ? phone : null }, 'x');",
      "log.info({ who: ok ? 'a' : email }, 'x');",
      "log.info({ who: ok ? to : '' }, 'x');",
      "log.info({ contact }, 'x');",
      "log.error({ payload: rt.contact }, 'x');",
      "log.debug({ c: contact }, 'x');",
      'log.debug(`msg="${messageContent.slice(0, 40)}"`);',
      'log.info(`nenhum botão ("${messageContent}")`);',
    ];
    for (const line of bad) expect(forbiddenLogCalls(line), line).toHaveLength(1);
    const ok = [
      "log.info({ contactId, hadOldPhone: !!oldPhone, hasNewPhone: !!newPhone }, 'Contato trocou de número');",
      "log.info({ textLength: parsed.text?.length ?? 0 }, 'Mensagem recebida');",
      "log.info({ phone: maskPhone(phone) }, 'x');",
      "log.info({ hasPhone: phone ? true : false }, 'x');",
      "log.info({ contactId: contact?.id ?? null }, 'x');",
      "log.debug(`msgLen=${messageContent.length}`);",
    ];
    for (const line of ok) expect(forbiddenLogCalls(line), line).toEqual([]);
  });
});
