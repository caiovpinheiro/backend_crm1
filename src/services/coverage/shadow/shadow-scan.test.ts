/**
 * Cobertura em sombra: provas SEM banco.
 *  - modo off/sem configuração não consulta nada além da leitura da chave;
 *  - nenhum caminho envia mensagem, emite evento em tempo real ou faz push;
 *  - a única escrita é na tabela de episódios;
 *  - peças puras (dono, origem, classificação do pendente, revisão, avaliação).
 * O comportamento contra Postgres está em shadow-scan.integration.test.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  findMany: vi.fn(async (_args?: unknown) => [] as unknown[]),
  queryRaw: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
  executeRaw: vi.fn(async (..._a: unknown[]) => 0),
  sends: {
    sendWhatsAppText: vi.fn(),
    sendWhatsAppMedia: vi.fn(),
    publishNewMessage: vi.fn(),
    publishOutboundNewMessage: vi.fn(),
    publishConversationUpdated: vi.fn(),
    publishConversationAssignment: vi.fn(),
    publishConversationTimelineUpdated: vi.fn(),
    sendWebPush: vi.fn(),
  },
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: { findMany: h.findMany },
    $queryRawUnsafe: h.queryRaw,
    $executeRawUnsafe: h.executeRaw,
  },
}));
vi.mock("@/lib/send-whatsapp", () => ({
  sendWhatsAppText: h.sends.sendWhatsAppText,
  sendWhatsAppMedia: h.sends.sendWhatsAppMedia,
}));
vi.mock("@/lib/realtime-events", () => ({
  publishNewMessage: h.sends.publishNewMessage,
  publishOutboundNewMessage: h.sends.publishOutboundNewMessage,
  publishConversationUpdated: h.sends.publishConversationUpdated,
  publishConversationAssignment: h.sends.publishConversationAssignment,
  publishConversationTimelineUpdated: h.sends.publishConversationTimelineUpdated,
}));
vi.mock("@/lib/web-push", () => ({ sendWebPush: h.sends.sendWebPush }));

import {
  endReasonFor,
  evaluateEpisode,
  fieldsOfEpisode,
  lastWindowOpenStart,
  nextReviewFor,
  ownerKindOf,
  pickShadowOrgs,
  priorOriginOf,
  processHumanWaitCoverage,
  resetShadowScanCachesForTest,
  summarizePending,
  type EvaluateInput,
} from "./shadow-scan";
import { parseHumanWaitCoverageConfig, type HumanWaitCoverageConfig } from "../config";
import type { OpenEpisodeRow, RawDb, StateRow } from "./shadow-sql";

const MIN = 60_000;
const NOW = new Date("2026-12-10T15:00:00.000Z");
const ago = (m: number) => new Date(NOW.getTime() - m * MIN);

function cfg(over: Record<string, unknown> = {}): HumanWaitCoverageConfig {
  const r = parseHumanWaitCoverageConfig({
    version: 1,
    revision: 4,
    enabled: true,
    mode: "shadow",
    holdoutPercent: 0,
    rules: [{ id: "r1", when: "always", owners: ["person", "queueAfterTransfer"], notifyCustomer: { enabled: true } }],
    ...over,
  });
  if (!r.ok) throw new Error(r.errors.join(" | "));
  return r.config;
}

const settingRow = (orgId: string, value: unknown) => ({
  organizationId: orgId,
  value: typeof value === "string" ? value : JSON.stringify(value),
});

function state(over: Partial<StateRow> = {}): StateRow {
  return {
    conversationId: "conv-1",
    organizationId: "org-1",
    status: "OPEN",
    departmentId: "dep-1",
    channelId: "ch-1",
    channelType: "whatsapp_meta",
    contactId: "ct-1",
    waJid: null,
    lastInboundAt: ago(40),
    assignedToId: "u-1",
    assigneeType: "HUMAN",
    stateOwner: null,
    lastHumanOutAt: null,
    anchorMessageId: "m-1",
    anchorAt: ago(40),
    humanOutAfterEpisodeAnchorAt: null,
    nonHumanOutAfterAnchor: false,
    priorAuthorType: null,
    priorHasAiAgent: null,
    automationWait: false,
    ...over,
  };
}

function input(over: Partial<EvaluateInput> = {}): EvaluateInput {
  return {
    config: cfg(),
    now: NOW,
    state: state(),
    anchorMessageId: "m-1",
    anchorAt: ago(40),
    pending: { kind: "text", optedOut: false, count: 1 },
    businessOpen: true,
    proactiveSendsStopped: false,
    episodesTodayForConversation: 0,
    episodesTodayForOrg: 0,
    existing: null,
    ...over,
  };
}

const forbiddenSpies = () => Object.values(h.sends);

beforeEach(() => {
  vi.clearAllMocks();
  resetShadowScanCachesForTest();
});

// ---------------------------------------------------------------------------
describe("sem configuração = comportamento atual: só lê a chave e sai", () => {
  it("padrão (leitura real da chave): 1 leitura, nenhuma consulta ou escrita crua", async () => {
    const s = await processHumanWaitCoverage(NOW);
    expect(s).toMatchObject({ orgsEnabled: 0, orgsScanned: 0, discovered: 0, reviewed: 0, recorded: 0 });
    expect(h.findMany).toHaveBeenCalledTimes(1);
    expect(h.findMany.mock.calls[0]![0]).toMatchObject({ where: { key: "conversation.humanWaitCoverage" } });
    expect(h.queryRaw).not.toHaveBeenCalled();
    expect(h.executeRaw).not.toHaveBeenCalled();
    for (const spy of forbiddenSpies()) expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ["ausente", []],
    ["desligada", [settingRow("o1", { version: 1, enabled: false, rules: [{ id: "r" }] })]],
    ["modo off", [settingRow("o1", { version: 1, enabled: true, mode: "off", rules: [{ id: "r" }] })]],
    ["modo ativo (rejeitado pela validação)", [settingRow("o1", { version: 1, enabled: true, mode: "active", rules: [{ id: "r" }] })]],
    ["ligada sem regras", [settingRow("o1", { version: 1, enabled: true, mode: "shadow", rules: [] })]],
    ["JSON quebrado", [settingRow("o1", "{nao e json")]],
    ["valor inválido", [settingRow("o1", { version: 9, lixo: true })]],
    ["texto vazio", [settingRow("o1", "")]],
  ])("%s: não toca em nada além da leitura", async (_n, rows) => {
    const db: RawDb = { $queryRawUnsafe: vi.fn() as never, $executeRawUnsafe: vi.fn() as never };
    const readKill = vi.fn();
    const s = await processHumanWaitCoverage(NOW, { db, readSettings: async () => rows, readKillSwitches: readKill as never });
    expect(s.orgsEnabled).toBe(0);
    expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
    expect(readKill).not.toHaveBeenCalled();
  });

  it("pickShadowOrgs liga só sombra válida com regra", () => {
    const orgs = pickShadowOrgs([
      settingRow("a", { version: 1, enabled: true, mode: "shadow", rules: [{ id: "r1" }] }),
      settingRow("b", { version: 1, enabled: false, mode: "shadow", rules: [{ id: "r1" }] }),
    ]);
    expect(orgs.map((o) => o.organizationId)).toEqual(["a"]);
  });
});

// ---------------------------------------------------------------------------
function fakeDb() {
  const writes: string[] = [];
  const all: string[] = [];
  const db: RawDb = {
    $queryRawUnsafe: (async (sql: string, ...p: unknown[]) => {
      all.push(sql);
      if (sql.includes("to_regclass")) return [{ ok: true }];
      if (sql.includes("INSERT INTO")) {
        writes.push(sql);
        return [{ id: p[0] }];
      }
      if (sql.includes('ORDER BY c."lastInboundAt" ASC')) return ["conv-1"].map((id) => ({ id }));
      if (sql.includes('e."endedAt" IS NULL AND e."nextReviewAt"')) return [];
      if (sql.includes("unnest($1::text[], $3::text[])")) return [state()];
      if (sql.includes("a(cid, at)")) {
        return [{ conversationId: "conv-1", messageType: "text", createdAt: ago(40), content: "Voces atendem hoje?" }];
      }
      if (sql.includes("GROUP BY e.\"conversationId\"")) return [];
      if (sql.includes("count(*)::int AS n")) return [{ n: 0 }];
      throw new Error(`consulta inesperada: ${sql.slice(0, 80)}`);
    }) as never,
    $executeRawUnsafe: (async (sql: string) => {
      all.push(sql);
      writes.push(sql);
      return 1;
    }) as never,
  };
  return { db, writes, all };
}

describe("NÃO envia nada: prova", () => {
  it("fluxo completo com episódio elegível: nenhuma função de envio, evento ou push é chamada", async () => {
    const { db, writes } = fakeDb();
    const s = await processHumanWaitCoverage(NOW, {
      db,
      businessOpen: () => true,
      readSettings: async () => [settingRow("org-1", { version: 1, enabled: true, mode: "shadow", holdoutPercent: 0, rules: [{ id: "r1", when: "always", notifyCustomer: { enabled: true } }] })],
      readKillSwitches: async () => new Map([["org-1", false]]),
    });
    expect(s.recorded).toBe(1);
    expect(writes).toHaveLength(1);
    for (const [name, spy] of Object.entries(h.sends)) expect(spy, name).not.toHaveBeenCalled();
  });

  it("toda escrita é INSERT/UPDATE na tabela de episódios (nunca em mensagens, conversas, etc.)", async () => {
    const { db, writes, all } = fakeDb();
    await processHumanWaitCoverage(NOW, {
      db,
      businessOpen: () => true,
      readSettings: async () => [settingRow("org-1", { version: 1, enabled: true, mode: "shadow", holdoutPercent: 0, rules: [{ id: "r1", when: "always" }] })],
      readKillSwitches: async () => new Map([["org-1", false]]),
    });
    expect(writes.length).toBeGreaterThan(0);
    for (const sql of writes) expect(sql).toMatch(/^\s*(INSERT INTO|UPDATE) "conversation_coverage_episodes"/);
    for (const sql of all) {
      expect(sql).not.toMatch(/\b(DELETE FROM|TRUNCATE|DROP|ALTER)\b/i);
      if (!/^\s*(SELECT|WITH)/i.test(sql)) expect(sql).toMatch(/"conversation_coverage_episodes"/);
    }
  });

  it("fonte: a varredura só importa módulos da lista permitida (nenhum de envio)", () => {
    const allowed = new Set([
      "node:crypto",
      "@/lib/ai-agents/tabulation-classify-policy",
      "@/lib/logger",
      "@/lib/proactive-send-guard",
      "@/lib/prisma-base",
      "@/services/ai-v2/agenda",
      "@/services/ai/human-queue-policy",
      "../config",
      "../rules",
      "./shadow-sql",
    ]);
    for (const f of ["shadow-scan.ts", "shadow-sql.ts"]) {
      const src = readFileSync(path.resolve(__dirname, f), "utf8");
      const specs = [...src.matchAll(/(?:from|import\()\s*"([^"]+)"/g)].map((m) => m[1]!);
      expect(specs.length).toBeGreaterThan(0);
      for (const sp of specs) expect(allowed.has(sp), `${f} importa ${sp}`).toBe(true);
      // `proactive-send-guard` só fornece a chave e o parser do kill switch.
      expect(src).not.toMatch(/checkProactiveSend|assertProactive|withProactiveSendScope|enterProactiveSendScope/);
      expect(src).not.toMatch(/\bsend[A-Z]\w*\(|\bpublish[A-Z]\w*\(|\bemit\(/);
    }
  });
});

// ---------------------------------------------------------------------------
describe("peças puras", () => {
  it("dono", () => {
    expect(ownerKindOf({ assigneeType: "HUMAN", assignedToId: "u", stateOwner: null })).toBe("person");
    expect(ownerKindOf({ assigneeType: "AI", assignedToId: "u", stateOwner: null })).toBe("ai");
    expect(ownerKindOf({ assigneeType: null, assignedToId: null, stateOwner: "pessoa" })).toBe("queueAfterTransfer");
    expect(ownerKindOf({ assigneeType: null, assignedToId: null, stateOwner: "agente" })).toBe("unassigned");
    expect(ownerKindOf({ assigneeType: null, assignedToId: "x", stateOwner: null })).toBe("unknown");
  });

  it("origem da última saída antes da âncora", () => {
    expect(priorOriginOf({ priorAuthorType: null, priorHasAiAgent: null })).toBe("none");
    expect(priorOriginOf({ priorAuthorType: "human", priorHasAiAgent: false })).toBe("human");
    expect(priorOriginOf({ priorAuthorType: "bot", priorHasAiAgent: true })).toBe("ai");
    expect(priorOriginOf({ priorAuthorType: "bot", priorHasAiAgent: false })).toBe("automation");
    expect(priorOriginOf({ priorAuthorType: "system", priorHasAiAgent: false })).toBe("automation");
  });

  describe("classificação do pendente (texto só em memória)", () => {
    const m = (messageType: string, content: string | null) => ({ conversationId: "c", messageType, createdAt: NOW, content });
    it("pergunta = texto", () => expect(summarizePending([m("text", "Voces abrem hoje?")], false).kind).toBe("text"));
    it("só cortesia", () => expect(summarizePending([m("text", "ok"), m("text", "obrigado")], false).kind).toBe("courtesy"));
    it("cortesia + pergunta = texto", () => expect(summarizePending([m("text", "ok"), m("text", "e o horario de sexta?")], false).kind).toBe("text"));
    it("áudio sem texto", () => expect(summarizePending([m("audio", null)], false).kind).toBe("audio_without_transcript"));
    it("imagem sem legenda", () => expect(summarizePending([m("image", null)], false).kind).toBe("media_without_text"));
    it("imagem com legenda-pergunta = texto", () => expect(summarizePending([m("image", "qual o valor?")], false).kind).toBe("text"));
    it("resposta interativa conta", () => expect(summarizePending([m("interactive", null)], false).kind).toBe("text"));
    it("grupo", () => expect(summarizePending([m("text", "oi tudo bem?")], true).kind).toBe("group"));
    it("opt-out detectado, e o texto não aparece no resultado", () => {
      const r = summarizePending([m("text", "pare de mandar mensagem")], false);
      expect(r.optedOut).toBe(true);
      expect(JSON.stringify(r)).not.toMatch(/pare de mandar/);
    });
    it("contagem", () => expect(summarizePending([m("text", "a b c?"), m("text", "d?")], false).count).toBe(2));
  });

  it("próxima revisão: 60 s perto do vencimento, 10 min depois; bloqueio 5 min; retryAt antecipa", () => {
    const due = ago(5);
    expect(nextReviewFor("would_act", NOW, due, null).getTime() - NOW.getTime()).toBe(MIN);
    expect(nextReviewFor("would_act", NOW, ago(40), null).getTime() - NOW.getTime()).toBe(10 * MIN);
    expect(nextReviewFor("blocked", NOW, null, null).getTime() - NOW.getTime()).toBe(5 * MIN);
    const retry = new Date(NOW.getTime() + 2 * MIN);
    expect(nextReviewFor("blocked", NOW, null, retry).getTime() - NOW.getTime()).toBe(2 * MIN);
    // retry já vencido: nunca antes de 30 s (sem laço apertado)
    expect(nextReviewFor("blocked", NOW, null, ago(1)).getTime() - NOW.getTime()).toBe(30_000);
  });

  describe("evaluateEpisode", () => {
    it("elegível: ações planejadas, âncora + espera = dueAt, nada de envio", () => {
      const r = evaluateEpisode(input());
      expect(r.keep).toBe(false);
      expect(r.end).toBeNull();
      expect(r.fields).toMatchObject({
        outcome: "would_act", arm: "treatment", plannedActions: ["notify_customer", "alert_owner"],
        waitMinutes: 30, ownerKind: "person", configRevision: 4, mode: "shadow", blockReason: null,
      });
      expect(r.fields.dueAt!.getTime()).toBe(ago(40).getTime() + 30 * MIN);
    });

    it("when=business: dueAt e decisão usam o mesmo início de relógio (abertura da janela), não a âncora", () => {
      const c = cfg({ rules: [{ id: "r1", when: "business", owners: ["person"], notifyCustomer: { enabled: true } }] });
      const openedAt = ago(5);
      const base = { config: c, anchorAt: ago(600), state: state({ anchorAt: ago(600), lastInboundAt: ago(10) }), windowOpenSince: () => openedAt };
      const early = evaluateEpisode(input(base));
      expect(early.fields).toMatchObject({ outcome: "blocked", blockReason: "wait_not_elapsed" });
      expect(early.fields.dueAt!.getTime()).toBe(openedAt.getTime() + 30 * MIN);
      const late = evaluateEpisode(input({ ...base, now: new Date(NOW.getTime() + 26 * MIN) }));
      expect(late.fields.outcome).toBe("would_act");
      expect(late.fields.dueAt!.getTime()).toBe(openedAt.getTime() + 30 * MIN);
      // Sem calendário: relógio da âncora, como antes.
      const none = evaluateEpisode(input({ ...base, windowOpenSince: undefined }));
      expect(none.fields.dueAt!.getTime()).toBe(ago(600).getTime() + 30 * MIN);
    });

    it("kill switch vira ação descartada, não envio", () => {
      const r = evaluateEpisode(input({ proactiveSendsStopped: true }));
      expect(r.fields.plannedActions).toEqual(["alert_owner"]);
      expect(r.fields.droppedActions).toEqual(["notify_customer:kill_switch"]);
    });

    it("grupo de controle: outcome control com o que teria feito", () => {
      const c = cfg({ holdoutPercent: 50 });
      let id = "";
      for (let i = 0; i < 200; i++) {
        const cand = `c-${i}`;
        const r = evaluateEpisode(input({ config: c, state: state({ conversationId: cand }) }));
        if (r.fields.outcome === "control") { id = cand; break; }
      }
      expect(id).not.toBe("");
      const r = evaluateEpisode(input({ config: c, state: state({ conversationId: id }) }));
      expect(r.fields).toMatchObject({ outcome: "control", arm: "control", plannedActions: ["notify_customer", "alert_owner"] });
      expect(r.fields.holdoutBucket).toBeGreaterThanOrEqual(0);
    });

    it("espera não vencida: bloqueio transitório com nova revisão marcada", () => {
      const r = evaluateEpisode(input({ anchorAt: ago(10), state: state({ lastInboundAt: ago(10), anchorAt: ago(10) }) }));
      expect(r.fields).toMatchObject({ outcome: "blocked", blockReason: "wait_not_elapsed", plannedActions: [] });
      // Bloqueio transitório: revisa em 5 min (ou antes, se a espera vencer antes disso).
      expect(r.fields.nextReviewAt!.getTime()).toBe(NOW.getTime() + 5 * MIN);
    });

    it("episódio que já agiria: bloqueio posterior não desfaz (keep); dono fora do escopo encerra", () => {
      const existing = { outcome: "would_act", plannedActions: ["notify_customer", "alert_owner"] };
      const opt = evaluateEpisode(input({ existing, pending: { kind: "text", optedOut: true, count: 2 } }));
      expect(opt.keep).toBe(true);
      expect(opt.end).toBeNull();
      const owner = evaluateEpisode(input({ existing, state: state({ assigneeType: "AI" }) }));
      expect(owner.keep).toBe(true);
      expect(owner.end).toBe("owner_changed");
    });

    const withSupervisor = () => cfg({ rules: [{ id: "r1", when: "always", notifyCustomer: { enabled: true }, alert: { owner: true, supervisor: true, supervisorAfterMinutes: 60 } }] });

    it("sem ação nova (tudo já feito, supervisor ainda não venceu): mantém e agenda a revisão no X2", () => {
      const existing = { outcome: "would_act", plannedActions: ["notify_customer", "alert_owner"] };
      const r = evaluateEpisode(input({ existing, config: withSupervisor() }));
      expect(r.keep).toBe(true);
      expect(r.fields.nextReviewAt!.getTime()).toBeLessThanOrEqual(NOW.getTime() + MIN);
    });

    it("X2 vencido: acumula alert_supervisor sem repetir as anteriores", () => {
      const existing = { outcome: "would_act", plannedActions: ["notify_customer", "alert_owner"] };
      const late = new Date(NOW.getTime() + 25 * MIN);
      const r = evaluateEpisode(input({ existing, now: late, config: withSupervisor() }));
      expect(r.keep).toBe(false);
      expect(r.fields.plannedActions).toEqual(["notify_customer", "alert_owner", "alert_supervisor"]);
    });
  });

  it("fieldsOfEpisode devolve o que está gravado (para encerrar sem perder o desfecho)", () => {
    const ep: OpenEpisodeRow = {
      id: "e1", conversationId: "c", anchorMessageId: "m", anchorAt: ago(40), departmentId: "d", channelId: "ch",
      ownerKind: "person", ruleId: "r1", configRevision: 4, mode: "shadow", arm: "control", holdoutBucket: 12,
      outcome: "control", blockReason: null, plannedActions: ["alert_owner"], droppedActions: [],
      priorOutboundOrigin: "automation", pendingInboundCount: 2, waitMinutes: 30, dueAt: ago(10),
      lastInboundSeenAt: ago(35), firstActAt: ago(9), evaluations: 3,
    };
    expect(fieldsOfEpisode(ep)).toMatchObject({ outcome: "control", arm: "control", holdoutBucket: 12, ruleId: "r1", priorOutboundOrigin: "automation", endedAt: null });
  });
});

describe("lastWindowOpenStart (início da janela da regra)", () => {
  const T = (iso: string) => new Date(iso);
  // Expediente sintético: aberto das 11:00Z às 22:00Z, todo dia.
  const open = (d: Date) => d.getUTCHours() >= 11 && d.getUTCHours() < 22;

  it("business, aberto agora: abertura de hoje", () => {
    expect(lastWindowOpenStart(T("2026-12-10T15:07:00Z"), "business", open)!.toISOString()).toBe("2026-12-10T11:00:00.000Z");
  });
  it("business, fechado agora: abertura mais recente (ontem)", () => {
    expect(lastWindowOpenStart(T("2026-12-10T05:00:00Z"), "business", open)!.toISOString()).toBe("2026-12-09T11:00:00.000Z");
  });
  it("outside, fechado agora: fechamento mais recente", () => {
    expect(lastWindowOpenStart(T("2026-12-10T05:00:00Z"), "outside", open)!.toISOString()).toBe("2026-12-09T22:00:00.000Z");
  });
  it("always e calendário desconhecido: null (relógio da âncora)", () => {
    expect(lastWindowOpenStart(T("2026-12-10T15:00:00Z"), "always", open)).toBeNull();
    expect(lastWindowOpenStart(T("2026-12-10T15:00:00Z"), "business", () => null)).toBeNull();
  });
  it("janela aberta o tempo todo: devolve um instante antigo (nunca depois da âncora)", () => {
    const r = lastWindowOpenStart(T("2026-12-10T15:00:00Z"), "business", () => true)!;
    expect(r.getTime()).toBeLessThan(T("2026-12-10T15:00:00Z").getTime() - 7 * 24 * 60 * MIN);
  });
});

describe("endReasonFor (encerramento do episódio aberto)", () => {
  const ep = { lastInboundSeenAt: ago(40) };
  const DAY = 24 * 60 * MIN;
  it("respondeu e fechou entre revisões: human_replied (a resposta vem primeiro)", () => {
    expect(endReasonFor({ status: "RESOLVED", humanOutAfterEpisodeAnchorAt: ago(3), lastInboundAt: ago(40) }, ep, NOW, DAY)).toBe("human_replied");
  });
  it("fechou sem resposta humana: conversation_closed", () => {
    expect(endReasonFor({ status: "RESOLVED", humanOutAfterEpisodeAnchorAt: null, lastInboundAt: ago(40) }, ep, NOW, DAY)).toBe("conversation_closed");
  });
  it("cliente calado por mais que a janela: expired; escrevendo ainda: segue aberto mesmo com âncora velha", () => {
    expect(endReasonFor({ status: "OPEN", humanOutAfterEpisodeAnchorAt: null, lastInboundAt: ago(26 * 60) }, ep, NOW, DAY)).toBe("expired");
    expect(endReasonFor({ status: "OPEN", humanOutAfterEpisodeAnchorAt: null, lastInboundAt: ago(10) }, ep, NOW, DAY)).toBeNull();
  });
});
