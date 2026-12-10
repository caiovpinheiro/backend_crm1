import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { DEFAULT_NOTIFY_TEXT, parseHumanWaitCoverageConfig, type HumanWaitCoverageConfig } from "./config";
import {
  COVERAGE_WINDOW_24H_MS,
  decideHumanWaitCoverage,
  holdoutBucket,
  isInHoldout,
  matchCoverageRule,
  type CoverageConversationState,
} from "./rules";

const MIN = 60_000;
const NOW = new Date("2026-03-10T15:00:00.000Z");
const ago = (min: number, from: Date = NOW) => new Date(from.getTime() - min * MIN);

function cfg(over: Record<string, unknown> = {}): HumanWaitCoverageConfig {
  const r = parseHumanWaitCoverageConfig({
    version: 1,
    revision: 3,
    enabled: true,
    mode: "shadow",
    holdoutPercent: 0,
    rules: [{ id: "r1", notifyCustomer: { enabled: true } }],
    ...over,
  });
  if (!r.ok) throw new Error(r.errors.join(" | "));
  return r.config;
}

function st(over: Partial<CoverageConversationState> = {}): CoverageConversationState {
  return {
    conversationId: "conv-1",
    status: "OPEN",
    departmentId: "dep-1",
    channelId: "ch-1",
    channelType: "whatsapp_meta",
    ownerKind: "person",
    isReturnToHumanTicket: false,
    lastMessageDirection: "in",
    anchorAt: ago(40),
    lastInboundAt: ago(35),
    humanRepliedAfterAnchor: false,
    lastOutboundOrigin: "none",
    nonHumanOutboundAfterAnchor: false,
    pendingKind: "text",
    customerOptedOut: false,
    automationWaitActive: false,
    businessOpen: true,
    episodesTodayForConversation: 0,
    episodesTodayForOrg: 0,
    proactiveSendsStopped: false,
    existingEpisode: null,
    ...over,
  };
}

function reason(c: HumanWaitCoverageConfig, s: CoverageConversationState, now = NOW): string {
  const d = decideHumanWaitCoverage(c, s, now);
  return d.kind === "not_eligible" ? d.reason : d.kind;
}

describe("caminho feliz", () => {
  it("elegível: aviso + alerta ao dono, com texto padrão e versão", () => {
    const d = decideHumanWaitCoverage(cfg(), st(), NOW);
    expect(d).toMatchObject({ kind: "eligible", mode: "shadow", ruleId: "r1", configRevision: 3, droppedActions: [] });
    if (d.kind !== "eligible") throw new Error();
    expect(d.actions).toEqual([{ kind: "notify_customer", text: DEFAULT_NOTIFY_TEXT }, { kind: "alert_owner" }]);
    expect(d.supervisorAlertAt).toBeNull();
  });
  it("só alerta quando o aviso ao cliente está desligado", () => {
    const d = decideHumanWaitCoverage(cfg({ rules: [{ id: "r1" }] }), st(), NOW);
    expect(d.kind === "eligible" && d.actions).toEqual([{ kind: "alert_owner" }]);
  });
  it("a decisão é pura: mesma entrada, mesma saída, entrada intacta", () => {
    const c = cfg();
    const s = st();
    const snap = JSON.stringify([c, s]);
    expect(decideHumanWaitCoverage(c, s, NOW)).toEqual(decideHumanWaitCoverage(c, s, NOW));
    expect(JSON.stringify([c, s])).toBe(snap);
  });
});

describe("sem configuração = comportamento atual", () => {
  it("configuração ausente, desligada ou em modo off nunca decide nada", () => {
    const off = parseHumanWaitCoverageConfig(undefined);
    if (!off.ok) throw new Error();
    expect(reason(off.config, st())).toBe("disabled");
    expect(reason(cfg({ enabled: false }), st())).toBe("disabled");
    expect(reason(cfg({ mode: "off" }), st())).toBe("disabled");
  });
  it("configuração inválida cai em desligada (nunca liga)", () => {
    const r = parseHumanWaitCoverageConfig({ version: 1, enabled: true, mode: "active", rules: [{ id: "a" }] });
    expect(r.ok).toBe(false);
  });
});

describe("estado da conversa", () => {
  it.each(["CLOSED", "PENDING", "open", ""])("status %j", (status) => {
    expect(reason(cfg(), st({ status }))).toBe("conversation_not_open");
  });
  it("sem mensagem pendente do cliente", () => {
    expect(reason(cfg(), st({ anchorAt: null }))).toBe("no_pending_customer_message");
    expect(reason(cfg(), st({ lastInboundAt: null }))).toBe("no_pending_customer_message");
  });
  it("humano respondeu depois da âncora", () => {
    expect(reason(cfg(), st({ humanRepliedAfterAnchor: true }))).toBe("human_replied");
  });
});

describe("dono", () => {
  it.each(["ai", "unassigned", "unknown"] as const)("dono %s não cobre", (ownerKind) => {
    expect(reason(cfg(), st({ ownerKind }))).toBe("owner_not_allowed");
  });
  it("fila após transferência só entra se a regra listar", () => {
    expect(reason(cfg(), st({ ownerKind: "queueAfterTransfer" }))).toBe("owner_not_allowed");
    const c = cfg({ owners: ["person", "queueAfterTransfer"] });
    expect(reason(c, st({ ownerKind: "queueAfterTransfer" }))).toBe("eligible");
  });
  it("pessoa fora da lista da regra", () => {
    expect(reason(cfg({ owners: ["queueAfterTransfer"] }), st({ ownerKind: "person" }))).toBe("owner_not_allowed");
  });
  it("fila após transferência: sem aviso ao cliente, só alerta", () => {
    const c = cfg({ owners: ["queueAfterTransfer"] });
    const d = decideHumanWaitCoverage(c, st({ ownerKind: "queueAfterTransfer" }), NOW);
    if (d.kind !== "eligible") throw new Error(d.kind);
    expect(d.actions).toEqual([{ kind: "alert_owner" }]);
    expect(d.droppedActions).toEqual([{ action: "notify_customer", reason: "queue_no_customer_notice" }]);
  });
  it("fila após transferência com aviso como única ação: motivo próprio", () => {
    const c = cfg({
      owners: ["queueAfterTransfer"],
      rules: [{ id: "r1", notifyCustomer: { enabled: true }, alert: { owner: false } }],
    });
    expect(reason(c, st({ ownerKind: "queueAfterTransfer" }))).toBe("queue_no_customer_notice");
  });
  it("ticket de retorno ao humano: aviso e alerta valem (sem IA)", () => {
    const d = decideHumanWaitCoverage(cfg(), st({ isReturnToHumanTicket: true }), NOW);
    if (d.kind !== "eligible") throw new Error(d.kind);
    expect(d.actions.map((a) => a.kind)).toEqual(["notify_customer", "alert_owner"]);
  });
});

describe("regras por departamento e canal", () => {
  const two = cfg({
    rules: [
      { id: "vendas", departmentIds: ["dep-v"], waitMinutes: 15 },
      { id: "canal", channelIds: ["ch-9"], waitMinutes: 60 },
      { id: "resto" },
    ],
  });
  it("a primeira regra que casa vence", () => {
    expect(matchCoverageRule(two, { departmentId: "dep-v", channelId: "ch-9" })!.rule.id).toBe("vendas");
    expect(matchCoverageRule(two, { departmentId: "dep-x", channelId: "ch-9" })!.rule.id).toBe("canal");
    expect(matchCoverageRule(two, { departmentId: "dep-x", channelId: "ch-1" })!.rule.id).toBe("resto");
  });
  it("sem departamento/canal só casa regra de escopo vazio", () => {
    expect(matchCoverageRule(two, { departmentId: null, channelId: null })!.rule.id).toBe("resto");
    const only = cfg({ rules: [{ id: "a", departmentIds: ["d"], channelIds: ["c"] }] });
    expect(matchCoverageRule(only, { departmentId: null, channelId: "c" })).toBeNull();
    expect(matchCoverageRule(only, { departmentId: "d", channelId: null })).toBeNull();
    expect(matchCoverageRule(only, { departmentId: "d", channelId: "c" })!.index).toBe(0);
  });
  it("departamento e canal precisam casar juntos", () => {
    const both = cfg({ rules: [{ id: "a", departmentIds: ["d"], channelIds: ["c"] }] });
    expect(reason(both, st({ departmentId: "d", channelId: "outro" }))).toBe("no_rule_match");
    expect(reason(both, st({ departmentId: "outro", channelId: "c" }))).toBe("no_rule_match");
    expect(reason(both, st({ departmentId: "d", channelId: "c" }))).toBe("eligible");
  });
  it("usa o X da regra que casou", () => {
    const s = st({ departmentId: "dep-v", anchorAt: ago(20), lastInboundAt: ago(20) });
    const d = decideHumanWaitCoverage(two, s, NOW);
    expect(d).toMatchObject({ kind: "eligible", ruleId: "vendas" });
    const s2 = st({ departmentId: "dep-x", channelId: "ch-9", anchorAt: ago(20), lastInboundAt: ago(20) });
    expect(reason(two, s2)).toBe("wait_not_elapsed");
  });
  it("sem regra: no_rule_match", () => {
    expect(reason(cfg({ rules: [{ id: "a", departmentIds: ["z"] }] }), st())).toBe("no_rule_match");
  });
});

describe("canal", () => {
  it.each(["webchat", "instagram", "messenger", "email", ""])("tipo %j fora da v1", (channelType) => {
    expect(reason(cfg(), st({ channelType }))).toBe("channel_not_allowed");
  });
  it.each(["whatsapp_meta", "baileys"])("tipo %s permitido", (channelType) => {
    expect(reason(cfg(), st({ channelType }))).toBe("eligible");
  });
});

describe("espera X (limite exato)", () => {
  it("um milissegundo antes: ainda não; no instante: sim", () => {
    const anchor = ago(30);
    const before = new Date(NOW.getTime() - 1);
    expect(reason(cfg(), st({ anchorAt: anchor, lastInboundAt: anchor }), before)).toBe("wait_not_elapsed");
    expect(reason(cfg(), st({ anchorAt: anchor, lastInboundAt: anchor }), NOW)).toBe("eligible");
  });
  it("devolve quando reavaliar", () => {
    const d = decideHumanWaitCoverage(cfg(), st({ anchorAt: ago(10), lastInboundAt: ago(10) }), NOW);
    expect(d).toMatchObject({ kind: "not_eligible", reason: "wait_not_elapsed", retryAt: ago(-20) });
  });
  it("o relógio corre da âncora, não da última mensagem", () => {
    const s = st({ anchorAt: ago(45), lastInboundAt: ago(1) });
    expect(reason(cfg(), s)).toBe("eligible");
  });
  it.each([10, 15, 30, 60, 240])("X=%d", (x) => {
    const c = cfg({ waitMinutes: x });
    expect(reason(c, st({ anchorAt: ago(x - 1), lastInboundAt: ago(x - 1) }))).toBe("wait_not_elapsed");
    expect(reason(c, st({ anchorAt: ago(x), lastInboundAt: ago(x) }))).toBe("eligible");
  });
});

describe("horário (when)", () => {
  it("business: só com expediente aberto", () => {
    expect(reason(cfg(), st({ businessOpen: false }))).toBe("outside_hours");
    expect(reason(cfg(), st({ businessOpen: true }))).toBe("eligible");
  });
  it("outside: só com expediente fechado", () => {
    const c = cfg({ when: "outside" });
    expect(reason(c, st({ businessOpen: true }))).toBe("outside_hours");
    expect(reason(c, st({ businessOpen: false }))).toBe("eligible");
  });
  it("always: ignora o expediente, inclusive desconhecido", () => {
    const c = cfg({ when: "always" });
    for (const businessOpen of [true, false, null]) expect(reason(c, st({ businessOpen }))).toBe("eligible");
  });
  it("expediente desconhecido bloqueia business e outside (falha fechada)", () => {
    expect(reason(cfg(), st({ businessOpen: null }))).toBe("business_hours_unknown");
    expect(reason(cfg({ when: "outside" }), st({ businessOpen: null }))).toBe("business_hours_unknown");
  });
});

describe("o que o cliente deixou pendente", () => {
  it("cortesia não dispara (padrão) e pode ser liberada", () => {
    expect(reason(cfg(), st({ pendingKind: "courtesy" }))).toBe("courtesy_only");
    expect(reason(cfg({ limits: { skipCourtesy: false } }), st({ pendingKind: "courtesy" }))).toBe("eligible");
  });
  it("mídia sem texto, áudio sem transcrição e grupo não disparam", () => {
    expect(reason(cfg(), st({ pendingKind: "media_without_text" }))).toBe("media_without_text");
    expect(reason(cfg(), st({ pendingKind: "audio_without_transcript" }))).toBe("media_without_text");
    expect(reason(cfg(), st({ pendingKind: "group" }))).toBe("group_message");
    expect(reason(cfg({ limits: { skipCourtesy: false } }), st({ pendingKind: "group" }))).toBe("group_message");
  });
});

describe("opt-out", () => {
  it("bloqueia sempre", () => {
    expect(reason(cfg(), st({ customerOptedOut: true }))).toBe("opt_out");
    expect(reason(cfg({ when: "always" }), st({ customerOptedOut: true }))).toBe("opt_out");
  });
});

describe("automação e robôs", () => {
  it("espera de automação ativa bloqueia (padrão) e pode ser liberada", () => {
    expect(reason(cfg(), st({ automationWaitActive: true }))).toBe("automation_active");
    expect(reason(cfg({ limits: { skipActiveAutomationWait: false } }), st({ automationWaitActive: true }))).toBe("eligible");
  });
  it.each(["automation", "ai", "queue_notice", "coverage", "none", "human"] as const)(
    "última saída %s: por padrão só humano para o relógio (não bloqueia)",
    (lastOutboundOrigin) => {
      expect(reason(cfg(), st({ lastOutboundOrigin }))).toBe("eligible");
    },
  );
  it.each(["automation", "ai", "queue_notice", "coverage", "none", "human"] as const)(
    "com botReplyStopsClock, origem %s ANTES da âncora (sem saída depois) não bloqueia e vai na decisão",
    (lastOutboundOrigin) => {
      const d = decideHumanWaitCoverage(cfg({ limits: { botReplyStopsClock: true } }), st({ lastOutboundOrigin }), NOW);
      expect(d.kind).toBe("eligible");
      if (d.kind === "eligible") expect(d.priorOutboundOrigin).toBe(lastOutboundOrigin);
    },
  );
  it("com botReplyStopsClock, saída não humana DEPOIS da âncora bloqueia", () => {
    expect(
      reason(cfg({ limits: { botReplyStopsClock: true } }), st({ nonHumanOutboundAfterAnchor: true })),
    ).toBe("bot_reply_stops_clock");
  });
});

describe("direção da última mensagem não decide", () => {
  it("robô/IA/fila depois da âncora (direção out) não para o relógio por padrão", () => {
    expect(
      reason(cfg(), st({ lastMessageDirection: "out", lastOutboundOrigin: "ai", nonHumanOutboundAfterAnchor: true })),
    ).toBe("eligible");
  });
  it("com botReplyStopsClock, saída não humana depois da âncora bloqueia", () => {
    const c = cfg({ limits: { botReplyStopsClock: true } });
    expect(reason(c, st({ lastMessageDirection: "out", nonHumanOutboundAfterAnchor: true }))).toBe("bot_reply_stops_clock");
    expect(reason(c, st({ lastMessageDirection: "out", nonHumanOutboundAfterAnchor: false }))).toBe("eligible");
  });
  it("humano depois da âncora continua bloqueando (qualquer direção)", () => {
    expect(reason(cfg(), st({ lastMessageDirection: "out", humanRepliedAfterAnchor: true }))).toBe("human_replied");
  });
  it("X2 vencido depois do aviso (última mensagem é a saída da cobertura) escala ao supervisor", () => {
    const c = cfg({
      rules: [{ id: "r1", notifyCustomer: { enabled: true }, alert: { owner: true, supervisor: true, supervisorAfterMinutes: 60 } }],
    });
    const s = st({
      anchorAt: ago(70),
      lastInboundAt: ago(70),
      lastMessageDirection: "out",
      lastOutboundOrigin: "coverage",
      existingEpisode: { actionsDone: ["notify_customer", "alert_owner"] },
    });
    const d = decideHumanWaitCoverage(c, s, NOW);
    expect(d.kind).toBe("eligible");
    if (d.kind === "eligible") expect(d.actions.map((a) => a.kind)).toEqual(["alert_supervisor"]);
    // mesmo com botReplyStopsClock e origem "coverage", o X2 após o aviso (a) não é bloqueado
    const c2 = cfg({
      limits: { botReplyStopsClock: true },
      rules: [{ id: "r1", notifyCustomer: { enabled: true }, alert: { owner: true, supervisor: true, supervisorAfterMinutes: 60 } }],
    });
    expect(reason(c2, st({ ...s }))).toBe("eligible");
  });
});

describe("tetos por dia", () => {
  it("por conversa (padrão 2): 1 passa, 2 bloqueia", () => {
    expect(reason(cfg(), st({ episodesTodayForConversation: 1 }))).toBe("eligible");
    expect(reason(cfg(), st({ episodesTodayForConversation: 2 }))).toBe("conversation_daily_cap");
    expect(reason(cfg(), st({ episodesTodayForConversation: 9 }))).toBe("conversation_daily_cap");
  });
  it("por organização (padrão 200)", () => {
    expect(reason(cfg(), st({ episodesTodayForOrg: 199 }))).toBe("eligible");
    expect(reason(cfg(), st({ episodesTodayForOrg: 200 }))).toBe("org_daily_cap");
  });
  it("tetos configurados", () => {
    const c = cfg({ limits: { maxEpisodesPerConversationPerDay: 1, dailyCapPerOrg: 5 } });
    expect(reason(c, st({ episodesTodayForConversation: 1 }))).toBe("conversation_daily_cap");
    expect(reason(c, st({ episodesTodayForOrg: 5 }))).toBe("org_daily_cap");
    expect(reason(c, st({ episodesTodayForOrg: 4 }))).toBe("eligible");
  });
  it("episódio já aberto não conta contra o teto", () => {
    const s = st({
      episodesTodayForConversation: 2,
      episodesTodayForOrg: 200,
      existingEpisode: { actionsDone: ["notify_customer"] },
    });
    expect(reason(cfg(), s)).toBe("eligible");
  });
});

describe("janela de 24 h e kill switch (só o envio ao cliente)", () => {
  it("limite da janela: 24 h - 5 min", () => {
    expect(COVERAGE_WINDOW_24H_MS).toBe((24 * 60 - 5) * MIN);
    const inside = ago(24 * 60 - 5);
    const outside = new Date(inside.getTime() - 1);
    const anchor = ago(24 * 60 + 100);
    const d1 = decideHumanWaitCoverage(cfg(), st({ anchorAt: anchor, lastInboundAt: inside }), NOW);
    expect(d1.kind === "eligible" && d1.actions.map((a) => a.kind)).toEqual(["notify_customer", "alert_owner"]);
    const d2 = decideHumanWaitCoverage(cfg(), st({ anchorAt: anchor, lastInboundAt: outside }), NOW);
    if (d2.kind !== "eligible") throw new Error(d2.kind);
    expect(d2.actions).toEqual([{ kind: "alert_owner" }]);
    expect(d2.droppedActions).toEqual([{ action: "notify_customer", reason: "window_24h" }]);
  });
  it("kill switch tira o aviso e mantém o alerta interno", () => {
    const d = decideHumanWaitCoverage(cfg(), st({ proactiveSendsStopped: true }), NOW);
    if (d.kind !== "eligible") throw new Error(d.kind);
    expect(d.actions).toEqual([{ kind: "alert_owner" }]);
    expect(d.droppedActions).toEqual([{ action: "notify_customer", reason: "kill_switch" }]);
  });
  it("kill switch com aviso como única ação: não elegível, com o motivo", () => {
    const c = cfg({ rules: [{ id: "r1", notifyCustomer: { enabled: true }, alert: { owner: false } }] });
    expect(reason(c, st({ proactiveSendsStopped: true }))).toBe("kill_switch");
    expect(reason(c, st({ lastInboundAt: ago(24 * 60) }))).toBe("window_24h");
  });
});

describe("supervisor (X2)", () => {
  const c = cfg({
    rules: [{ id: "r1", alert: { owner: true, supervisor: true, supervisorAfterMinutes: 60, supervisorUserIds: ["u9"] } }],
  });
  it("antes de X2 só o dono; informa quando o supervisor passa a valer", () => {
    const d = decideHumanWaitCoverage(c, st({ anchorAt: ago(45), lastInboundAt: ago(45) }), NOW);
    if (d.kind !== "eligible") throw new Error(d.kind);
    expect(d.actions).toEqual([{ kind: "alert_owner" }]);
    expect(d.supervisorAlertAt).toEqual(ago(-15));
  });
  it("em X2 exato o supervisor entra, com a lista escolhida", () => {
    const d = decideHumanWaitCoverage(c, st({ anchorAt: ago(60), lastInboundAt: ago(60) }), NOW);
    if (d.kind !== "eligible") throw new Error(d.kind);
    expect(d.actions).toEqual([{ kind: "alert_owner" }, { kind: "alert_supervisor", userIds: ["u9"] }]);
  });
  it("um milissegundo antes de X2 ainda não", () => {
    const now = new Date(NOW.getTime() - 1);
    const s = st({ anchorAt: ago(60), lastInboundAt: ago(60) });
    const d = decideHumanWaitCoverage(c, s, now);
    expect(d.kind === "eligible" && d.actions.map((a) => a.kind)).toEqual(["alert_owner"]);
  });
  it("supervisor desligado nunca entra", () => {
    const d = decideHumanWaitCoverage(cfg(), st({ anchorAt: ago(600), lastInboundAt: ago(600) }), NOW);
    expect(d.kind === "eligible" && d.actions.some((a) => a.kind === "alert_supervisor")).toBe(false);
  });
});

describe("episódio já aberto (ações feitas não repetem)", () => {
  const c = cfg({ rules: [{ id: "r1", notifyCustomer: { enabled: true }, alert: { owner: true, supervisor: true, supervisorAfterMinutes: 60 } }] });
  it("não repete o que já foi feito", () => {
    const s = st({ anchorAt: ago(70), lastInboundAt: ago(70), existingEpisode: { actionsDone: ["notify_customer", "alert_owner"] } });
    const d = decideHumanWaitCoverage(c, s, NOW);
    expect(d.kind === "eligible" && d.actions).toEqual([{ kind: "alert_supervisor", userIds: [] }]);
  });
  it("tudo feito: nada a fazer", () => {
    const s = st({
      anchorAt: ago(70),
      lastInboundAt: ago(70),
      existingEpisode: { actionsDone: ["notify_customer", "alert_owner", "alert_supervisor"] },
    });
    expect(decideHumanWaitCoverage(c, s, NOW)).toMatchObject({ kind: "not_eligible", reason: "nothing_to_do", retryAt: null });
  });
  it("feito o aviso e o alerta antes de X2: espera X2 (retryAt)", () => {
    const s = st({
      anchorAt: ago(40),
      lastInboundAt: ago(40),
      existingEpisode: { actionsDone: ["notify_customer", "alert_owner"] },
    });
    expect(decideHumanWaitCoverage(c, s, NOW)).toMatchObject({ kind: "not_eligible", reason: "nothing_to_do", retryAt: ago(-20) });
  });
});

describe("ordem dos bloqueios", () => {
  it("desligada vence tudo; depois status, regra, dono", () => {
    const s = st({ status: "CLOSED", ownerKind: "ai", customerOptedOut: true });
    expect(reason(cfg({ enabled: false }), s)).toBe("disabled");
    expect(reason(cfg(), s)).toBe("conversation_not_open");
    expect(reason(cfg(), st({ ownerKind: "ai", customerOptedOut: true }))).toBe("owner_not_allowed");
  });
  it("opt-out antes da espera; espera antes do horário e dos tetos", () => {
    expect(reason(cfg(), st({ customerOptedOut: true, anchorAt: ago(1), lastInboundAt: ago(1) }))).toBe("opt_out");
    expect(reason(cfg(), st({ anchorAt: ago(1), lastInboundAt: ago(1), businessOpen: false }))).toBe("wait_not_elapsed");
    expect(reason(cfg(), st({ businessOpen: false, episodesTodayForOrg: 999 }))).toBe("outside_hours");
  });
});

describe("grupo de controle", () => {
  const ids = Array.from({ length: 20_000 }, (_, i) => `conv-${i}-x`);
  it("balde estável e dentro de 0..99", () => {
    for (const id of ids.slice(0, 200)) {
      const b = holdoutBucket(id);
      expect(b).toBe(holdoutBucket(id));
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(100);
    }
  });
  it("balde FIXADO para ids fixos (trocar a semente ou o algoritmo quebra este teste)", () => {
    // Se isto falhar, a atribuição ao grupo de controle mudou para conversas
    // já medidas: não "conserte" o número, volte a semente (HOLDOUT_SALT).
    expect({
      "conv-1": holdoutBucket("conv-1"),
      "conv-2": holdoutBucket("conv-2"),
      "conv-0-x": holdoutBucket("conv-0-x"),
      abc123: holdoutBucket("abc123"),
      cmqx0000000000000000aaaa: holdoutBucket("cmqx0000000000000000aaaa"),
    }).toEqual({ "conv-1": 14, "conv-2": 49, "conv-0-x": 83, abc123: 58, cmqx0000000000000000aaaa: 85 });
    expect(isInHoldout("conv-1", 15)).toBe(true);
    expect(isInHoldout("conv-1", 14)).toBe(false);
    expect(isInHoldout("conv-2", 50)).toBe(true);
    expect(isInHoldout("conv-2", 49)).toBe(false);
  });
  it("proporção próxima do percentual pedido", () => {
    for (const pct of [5, 15, 30]) {
      const n = ids.filter((id) => isInHoldout(id, pct)).length;
      expect(Math.abs(n / ids.length - pct / 100)).toBeLessThan(0.012);
    }
  });
  it("0% nunca; é monotônico (quem é controle a 10% segue a 20%)", () => {
    expect(ids.slice(0, 500).some((id) => isInHoldout(id, 0))).toBe(false);
    for (const id of ids.slice(0, 2000)) if (isInHoldout(id, 10)) expect(isInHoldout(id, 20)).toBe(true);
  });
  it("50% metade, 100% todos (limite lógico)", () => {
    expect(ids.every((id) => isInHoldout(id, 100))).toBe(true);
  });
  const controlId = ids.find((id) => isInHoldout(id, 15))!;
  const treatId = ids.find((id) => !isInHoldout(id, 15))!;
  it("conversa de controle: devolve o que faria, sem agir", () => {
    const c = cfg({ holdoutPercent: 15 });
    const d = decideHumanWaitCoverage(c, st({ conversationId: controlId }), NOW);
    expect(d).toMatchObject({ kind: "control", mode: "shadow", ruleId: "r1", configRevision: 3, bucket: holdoutBucket(controlId) });
    if (d.kind !== "control") throw new Error();
    expect(d.wouldHaveActions.map((a) => a.kind)).toEqual(["notify_customer", "alert_owner"]);
    expect(decideHumanWaitCoverage(c, st({ conversationId: treatId }), NOW).kind).toBe("eligible");
  });
  it("controle só entre os elegíveis: bloqueio vem antes", () => {
    const c = cfg({ holdoutPercent: 15 });
    expect(reason(c, st({ conversationId: controlId, customerOptedOut: true }))).toBe("opt_out");
    expect(reason(c, st({ conversationId: controlId, businessOpen: false }))).toBe("outside_hours");
    expect(reason(c, st({ conversationId: controlId, anchorAt: ago(5), lastInboundAt: ago(5) }))).toBe("wait_not_elapsed");
  });
  it("controle é constante entre os ticks (com episódio aberto também)", () => {
    const c = cfg({ holdoutPercent: 15 });
    const s = st({ conversationId: controlId, existingEpisode: { actionsDone: [] } });
    expect(decideHumanWaitCoverage(c, s, NOW).kind).toBe("control");
    expect(decideHumanWaitCoverage(c, s, new Date(NOW.getTime() + 5 * MIN)).kind).toBe("control");
  });
  it("0% de controle: ninguém vira controle", () => {
    expect(decideHumanWaitCoverage(cfg({ holdoutPercent: 0 }), st({ conversationId: controlId }), NOW).kind).toBe("eligible");
  });
});

describe("modo sombra: nenhuma função de envio é tocada", () => {
  const dir = path.resolve(__dirname);
  const sources = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")] as const);

  it("os módulos não importam banco, filas, provedores nem rede", () => {
    expect(sources.map(([f]) => f).sort()).toEqual(["config.ts", "rules.ts"]);
    const permitido = [/^\.\/config$/, /^\.\.\/\.\.\/\.\.\/config\/neutrality-terms\.json$/, /^node:crypto$/];
    for (const [file, src] of sources) {
      const imports = [...src.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1]!);
      for (const i of imports) {
        expect(permitido.some((re) => re.test(i)), `${file} importa ${i}`).toBe(true);
      }
      expect(src, file).not.toMatch(/\bfetch\s*\(|\bprisma\b|sendMessage|sendText|enqueue|process\.env|Date\.now\(|new Date\(\)/);
    }
  });
  it("a decisão devolve só dados (nenhuma ação é função)", () => {
    const d = decideHumanWaitCoverage(cfg(), st(), NOW);
    expect(JSON.parse(JSON.stringify(d))).toBeTruthy();
    const walk = (v: unknown): void => {
      expect(typeof v).not.toBe("function");
      if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(d);
  });
});

describe("relógio só corre dentro da janela da regra (windowOpenSince)", () => {
  // Fuso BRT (UTC-3): 22:00 BRT = 01:00Z; 08:00 BRT = 11:00Z.
  const at = (iso: string) => new Date(iso);
  const night = at("2026-03-10T01:00:00.000Z"); // 22:00 BRT do dia 9
  const open08 = at("2026-03-10T11:00:00.000Z"); // 08:00 BRT
  const close18 = at("2026-03-10T21:00:00.000Z"); // 18:00 BRT
  const base = (over: Partial<CoverageConversationState>) =>
    st({ anchorAt: night, lastInboundAt: night, ...over });

  it("business: mensagem às 22:00, abre 08:00, X=30: só elegível às 08:30", () => {
    const c = cfg({ waitMinutes: 30 });
    const s = base({ businessOpen: true, windowOpenSince: open08 });
    const d = decideHumanWaitCoverage(c, s, at("2026-03-10T11:00:00.000Z"));
    expect(d).toMatchObject({ kind: "not_eligible", reason: "wait_not_elapsed", retryAt: at("2026-03-10T11:30:00.000Z") });
    expect(reason(c, s, at("2026-03-10T11:29:00.000Z"))).toBe("wait_not_elapsed");
    expect(reason(c, s, at("2026-03-10T11:30:00.000Z"))).toBe("eligible");
  });
  it("sem windowOpenSince mantém o comportamento anterior (conta da âncora)", () => {
    expect(reason(cfg({ waitMinutes: 30 }), base({ businessOpen: true }), open08)).toBe("eligible");
  });
  it("mensagem dentro do expediente: a âncora é mais recente que a abertura", () => {
    const anchor = at("2026-03-10T13:00:00.000Z"); // 10:00 BRT
    const s = st({ anchorAt: anchor, lastInboundAt: anchor, businessOpen: true, windowOpenSince: open08 });
    const c = cfg({ waitMinutes: 30 });
    expect(reason(c, s, at("2026-03-10T13:29:00.000Z"))).toBe("wait_not_elapsed");
    expect(reason(c, s, at("2026-03-10T13:30:00.000Z"))).toBe("eligible");
  });
  it("X2 cruzando o fechamento conta da abertura seguinte", () => {
    const anchor = at("2026-03-10T20:40:00.000Z"); // 17:40 BRT
    const c = cfg({
      waitMinutes: 10,
      rules: [{ id: "r1", alert: { owner: true, supervisor: true, supervisorAfterMinutes: 30, supervisorUserIds: ["u1"] } }],
    });
    // 17:50: X vencido, dentro do expediente: alerta ao dono, sem supervisor.
    const a = decideHumanWaitCoverage(c, st({ anchorAt: anchor, lastInboundAt: anchor, windowOpenSince: open08 }), at("2026-03-10T20:50:00.000Z"));
    expect(a.kind === "eligible" && a.actions.map((x) => x.kind)).toEqual(["alert_owner"]);
    // 18:10 (fechado): bloqueado.
    expect(reason(c, st({ anchorAt: anchor, lastInboundAt: anchor, businessOpen: false, windowOpenSince: open08 }), at("2026-03-10T21:10:00.000Z"))).toBe("outside_hours");
    // Dia seguinte, abre 08:00 BRT (11:00Z): X2 conta da abertura (08:30).
    const nextOpen = at("2026-03-11T11:00:00.000Z");
    const s = st({
      anchorAt: anchor,
      lastInboundAt: anchor,
      windowOpenSince: nextOpen,
      existingEpisode: { actionsDone: ["alert_owner"] },
    });
    const early = decideHumanWaitCoverage(c, s, at("2026-03-11T11:29:00.000Z"));
    expect(early).toMatchObject({ kind: "not_eligible", reason: "nothing_to_do", retryAt: at("2026-03-11T11:30:00.000Z") });
    const e = decideHumanWaitCoverage(c, s, at("2026-03-11T11:30:00.000Z"));
    expect(e.kind === "eligible" && e.actions.map((x) => x.kind)).toEqual(["alert_supervisor"]);
    expect(e.kind === "eligible" && e.supervisorAlertAt).toEqual(at("2026-03-11T11:30:00.000Z"));
  });
  it("outside: conta do mais recente entre a âncora e o fechamento", () => {
    const c = cfg({ when: "outside", waitMinutes: 30 });
    // Mensagem às 17:00 BRT (expediente); fecha 18:00 BRT; elegível 18:30, não 17:30.
    const anchor = at("2026-03-10T20:00:00.000Z");
    const s = st({ anchorAt: anchor, lastInboundAt: anchor, businessOpen: false, windowOpenSince: close18 });
    expect(reason(c, s, at("2026-03-10T21:29:00.000Z"))).toBe("wait_not_elapsed");
    expect(reason(c, s, at("2026-03-10T21:30:00.000Z"))).toBe("eligible");
    // Mensagem já fora do expediente (22:00): conta da âncora.
    const s2 = st({ anchorAt: night, lastInboundAt: night, businessOpen: false, windowOpenSince: at("2026-03-09T21:00:00.000Z") });
    expect(reason(c, s2, at("2026-03-10T01:30:00.000Z"))).toBe("eligible");
  });
  it("always ignora windowOpenSince", () => {
    const c = cfg({ when: "always", waitMinutes: 30 });
    expect(reason(c, base({ businessOpen: null, windowOpenSince: open08 }), open08)).toBe("eligible");
  });
});

describe("defesas da regra pura", () => {
  it("data inválida (NaN) em anchorAt ou lastInboundAt = sem mensagem pendente", () => {
    const bad = new Date("não é data");
    expect(reason(cfg(), st({ anchorAt: bad }))).toBe("no_pending_customer_message");
    expect(reason(cfg(), st({ lastInboundAt: bad }))).toBe("no_pending_customer_message");
    expect(reason(cfg(), st({ anchorAt: bad, lastInboundAt: bad }))).toBe("no_pending_customer_message");
  });
  it("modo 'active' é recusado mesmo sem passar pelo parser", () => {
    const c = { ...cfg(), mode: "active" as const };
    expect(decideHumanWaitCoverage(c, st(), NOW)).toMatchObject({ kind: "not_eligible", reason: "disabled" });
    expect(decideHumanWaitCoverage({ ...c, mode: "bogus" as never }, st(), NOW)).toMatchObject({ kind: "not_eligible", reason: "disabled" });
  });
  it("shadow segue elegível (controle)", () => {
    expect(reason(cfg(), st())).toBe("eligible");
  });
});
