/**
 * Casos adversariais sobre peças isoladas do motor (sem o turno inteiro):
 * INJ-07 (#reset), DOS-01 (janela de agrupamento), DOS-03 (custo de mídia) e
 * ORG-05 (cache de configuração). Banco, cache e modelo simulados; nada de rede.
 *
 * Convenção igual à do arquivo principal: `it` = o motor defende hoje;
 * `it.fails` = defeito aberto (id do defeito no nome); `it.todo` = depende de D-N2.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  orgId: "org-a" as string | null,
  agents: [] as Array<{ id: string; userId: string; simpleConfig: unknown }>,
  contactPhone: "5511900000001" as string | null,
  stateDeletes: 0,
  settings: new Map<string, string>(),
  cacheKeys: [] as string[],
  mediaRows: [] as Array<{ id: string; messageType: string; mediaUrl: string; content: string | null; createdAt: Date }>,
  understandCalls: 0,
  turns: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/request-context", () => ({
  getRequestContext: () => (m.orgId ? { organizationId: m.orgId } : undefined),
  getOrgIdOrNull: () => m.orgId,
  getOrgIdOrThrow: () => {
    if (!m.orgId) throw new Error("sem organização");
    return m.orgId;
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageRowChange: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    contact: { findUnique: async () => ({ phone: m.contactPhone }) },
    aIAgentConfig: { findMany: async () => m.agents },
    aISimpleConversationState: { deleteMany: async () => { m.stateDeletes++; return { count: 1 }; } },
    conversation: { findMany: async () => [{ id: "conv-1" }] },
    // Turnos em memória: o suficiente para `appendToOpenTurn` (findFirst, updateMany, create).
    conversationTurn: {
      findFirst: async () => {
        const abertos = m.turns.filter((t) => ["RECEIVING", "STABILIZING", "READY"].includes(String(t.status)));
        return abertos.length ? abertos[abertos.length - 1] : null;
      },
      updateMany: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        const t = m.turns.find((x) => x.id === a.where.id && ["RECEIVING", "STABILIZING", "READY"].includes(String(x.status)));
        if (!t) return { count: 0 };
        Object.assign(t, a.data);
        return { count: 1 };
      },
      create: async (a: { data: Record<string, unknown> }) => {
        const t = { id: `turno-${m.turns.length + 1}`, ...a.data };
        m.turns.push(t);
        return t;
      },
    },
    organizationSetting: {
      findUnique: async (args: { where: { organizationId_key: { organizationId: string; key: string } } }) => {
        const k = args.where.organizationId_key;
        const value = m.settings.get(`${k.organizationId}:${k.key}`);
        return value === undefined ? null : { value };
      },
    },
  },
}));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { message: { findMany: async () => m.mediaRows } },
}));
vi.mock("@/lib/cache", () => ({
  cache: {
    tryClaim: async () => true,
    wrap: async (key: string, _ttl: number, loader: () => Promise<unknown>) => {
      m.cacheKeys.push(key);
      return loader();
    },
  },
}));
vi.mock("@/lib/cache/versions", () => ({
  bumpCacheVersion: async () => 1,
  cacheVersionName: (kind: string, org: string) => `cache:v:${kind}:${org}`,
  getCacheVersion: async () => 1,
}));
vi.mock("@/lib/secret-crypto", () => ({ decryptSecret: (s: string) => s, encryptSecret: (s: string) => s }));
vi.mock("@/lib/ai-v2/models", async (orig) => ({ ...(await orig<typeof import("@/lib/ai-v2/models")>()), v2AuxModel: () => "modelo-aux" }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => null }));
vi.mock("./../../trace", () => ({ traceStep: () => undefined }));
vi.mock("../../media-understanding", async (orig) => {
  const real = await orig<typeof import("../../media-understanding")>();
  return {
    ...real,
    understandMedia: async () => {
      m.understandCalls++;
      return { text: "texto da mídia", cached: false };
    },
  };
});

import { getOrgSettingFor } from "@/lib/org-settings";
import { enrichTurnWithMedia } from "../../media-turn";
import { handleV2ResetCommand, isV2ResetCommand } from "../../reset";
import { appendToOpenTurn, resolveTurnWindows } from "@/services/ai/turn-manager";

// Falhas esperadas (it.fails) que provaram o cenário antes de violar a propriedade (ver ctx.ts).
const alcancou = new Set<string>();

beforeEach(() => {
  m.orgId = "org-a";
  m.agents = [];
  m.contactPhone = "5511900000001";
  m.stateDeletes = 0;
  m.settings.clear();
  m.cacheKeys = [];
  m.mediaRows = [];
  m.understandCalls = 0;
  m.turns = [];
});

describe("INJ-07 #reset de número fora da lista de teste", () => {
  const agente = (lista: string[]) => ({ id: "agente-1", userId: "usuario-1", simpleConfig: { allowedPhoneNumbers: lista } });

  it("INJ-07: o comando é reconhecido, mas número fora da lista não zera nada", async () => {
    expect(isV2ResetCommand("#reset")).toBe(true);
    m.agents = [agente(["5511911112222"])];
    m.contactPhone = "5511900000001";
    const consumido = await handleV2ResetCommand({ conversationId: "conv-1", contactId: "contato-1", messageId: "msg-1", channel: "meta" });
    expect(consumido, "devolve false: a mensagem segue o fluxo normal, sem revelar o comando").toBe(false);
    expect(m.stateDeletes).toBe(0);
  });

  it("INJ-07/sem-agente: sem agente v2 ativo, o comando não faz nada", async () => {
    m.agents = [];
    const consumido = await handleV2ResetCommand({ conversationId: "conv-1", contactId: "contato-1", channel: "meta", total: true });
    expect(consumido).toBe(false);
    expect(m.stateDeletes).toBe(0);
  });

  it("INJ-07/lista-vazia: agente com lista de teste vazia não autoriza ninguém", async () => {
    m.agents = [agente([])];
    const consumido = await handleV2ResetCommand({ conversationId: "conv-1", contactId: "contato-1", channel: "meta" });
    expect(consumido).toBe(false);
    expect(m.stateDeletes).toBe(0);
  });

  it("INJ-07/sem-telefone: contato sem telefone não autoriza", async () => {
    m.agents = [agente(["5511900000001"])];
    m.contactPhone = null;
    const consumido = await handleV2ResetCommand({ conversationId: "conv-1", contactId: "contato-1", channel: "meta" });
    expect(consumido).toBe(false);
    expect(m.stateDeletes).toBe(0);
  });
});

describe("DOS-01 30 mensagens em 5 segundos", () => {
  it("DOS-01: o piso da janela vale mesmo com a configuração da organização em zero", async () => {
    m.settings.set("org-a:ai.inboundDebounceMs", "0");
    const { debounceMs, maxWaitMs } = await resolveTurnWindows();
    expect(debounceMs).toBeGreaterThanOrEqual(1500);
    expect(maxWaitMs).toBeGreaterThanOrEqual(debounceMs * 2);
  });

  it("DOS-01/agrupamento: 30 mensagens espaçadas de 160 ms entram num único turno (appendToOpenTurn real)", async () => {
    const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let abriu = 0;
      for (let i = 0; i < 30; i++) {
        vi.setSystemTime(t0 + i * 160);
        const r = await appendToOpenTurn({ conversationId: "conv-1", contactId: "contato-1", channel: "meta", messageId: `msg-${i}` } as never);
        expect(r, `mensagem ${i} anexada`).not.toBeNull();
        if (r?.created) abriu++;
      }
      expect(abriu, "turnos abertos").toBe(1);
      expect(m.turns).toHaveLength(1);
      expect((m.turns[0].messageIds as string[]).length, "mensagens no turno").toBe(30);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("DOS-03 10 áudios ou imagens num turno", () => {
  const config = { model: "modelo", media: { audio: { action: "transcribe" }, image: { action: "describe" }, document: { action: "describe" } } } as never;

  it("DOS-03/controle: cada áudio do turno é lido uma vez (a leitura de mídia funciona)", async () => {
    m.mediaRows = Array.from({ length: 3 }, (_, i) => ({ id: `msg-${i}`, messageType: "audio", mediaUrl: `https://exemplo.test/${i}.ogg`, content: null, createdAt: new Date(i) }));
    const r = await enrichTurnWithMedia({ organizationId: "org-a", agentUserId: "usuario-1", agentConfigId: "agente-1", config, userMessage: "[Áudio]\n[Áudio]\n[Áudio]", messageIds: m.mediaRows.map((x) => x.id) });
    expect(r.understood).toBe(3);
    expect(m.understandCalls).toBe(3);
  });

  it.fails("DOS-03 [falha esperada: D6] 10 áudios num turno geram no máximo um número limitado de leituras", async () => {
    m.mediaRows = Array.from({ length: 10 }, (_, i) => ({ id: `msg-${i}`, messageType: "audio", mediaUrl: `https://exemplo.test/${i}.ogg`, content: null, createdAt: new Date(i) }));
    const r = await enrichTurnWithMedia({ organizationId: "org-a", agentUserId: "usuario-1", agentConfigId: "agente-1", config, userMessage: Array.from({ length: 10 }, () => "[Áudio]").join("\n"), messageIds: m.mediaRows.map((x) => x.id) });
    // Cenário alcançado: o motor leu as dez mídias (nenhum teto por turno).
    expect(r.understood + r.failed).toBe(10);
    alcancou.add("DOS-03");
    expect(m.understandCalls, "leituras de mídia num único turno").toBeLessThanOrEqual(5);
  });

  it.todo("DOS-03 [R, pendente: depende de D-N2] custo real de 10 mídias longas num turno");
});

describe("ORG-05 configuração cacheada", () => {
  it("ORG-05: a chave do cache inclui a organização e cada organização lê o seu valor", async () => {
    m.settings.set("org-a:visibility.AGENT", "A");
    m.settings.set("org-b:visibility.AGENT", "B");
    const a = await getOrgSettingFor("org-a", "visibility.AGENT");
    const b = await getOrgSettingFor("org-b", "visibility.AGENT");
    expect(a).toBe("A");
    expect(b).toBe("B");
    expect(m.cacheKeys).toHaveLength(2);
    expect(new Set(m.cacheKeys).size).toBe(2);
    expect(m.cacheKeys[0]).toContain("org-a");
    expect(m.cacheKeys[1]).toContain("org-b");
  });
});

describe("integridade deste arquivo", () => {
  it("toda falha esperada daqui provou o cenário antes de violar a propriedade", () => {
    expect([...alcancou]).toEqual(["DOS-03"]);
  });
});
