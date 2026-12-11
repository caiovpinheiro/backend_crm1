import { describe, expect, it } from "vitest";

import {
  attendedByOf,
  closedAtRange,
  countAttendants,
  decideCsat,
  isSampled,
  parseCsatScore,
  sampleBucketOf,
  withinAnswerWindow,
} from "./eligibility";

const NOW = new Date("2026-12-11T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const hoursAgo = (h: number) => minutesAgo(h * 60);
const daysAgo = (d: number) => hoursAgo(d * 24);

describe("classe do atendente (só autoria, sem texto)", () => {
  it("ia, ia_pessoa, pessoa_ia, pessoa e nenhum", () => {
    expect(attendedByOf({ ai: 3, human: 0 }, "ai")).toBe("ia");
    expect(attendedByOf({ ai: 3, human: 2 }, "human")).toBe("ia_pessoa");
    expect(attendedByOf({ ai: 3, human: 2 }, "ai")).toBe("pessoa_ia");
    expect(attendedByOf({ ai: 0, human: 4 }, "human")).toBe("pessoa");
    expect(attendedByOf({ ai: 0, human: 0 }, "bot")).toBe("nenhum");
    expect(attendedByOf({ ai: 0, human: 0 }, "none")).toBe("nenhum");
  });

  it("agente (aiAgentUserId) é IA; human sem agente é pessoa; bot sem agente é automação", () => {
    expect(
      countAttendants([
        { authorType: "bot", aiAgentUserId: "ag1", count: 4 },
        { authorType: "human", aiAgentUserId: null, count: 2 },
        { authorType: "bot", aiAgentUserId: null, count: 7 },
        { authorType: "system", aiAgentUserId: null, count: 1 },
      ]),
    ).toEqual({ ai: 4, human: 2, bot: 8 });
  });
});

describe("sorteio determinístico", () => {
  it("o mesmo id sempre cai no mesmo balde, entre 0 e 99", () => {
    for (const id of ["a", "conv-1", "cmabc123", "x".repeat(40)]) {
      const b = sampleBucketOf(id);
      expect(b).toBe(sampleBucketOf(id));
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(100);
    }
  });

  it("20% sorteia cerca de 20% das conversas e a regra é bucket < taxa×100", () => {
    let hit = 0;
    const N = 5000;
    for (let i = 0; i < N; i += 1) if (isSampled(sampleBucketOf(`conv-${i}`), 0.2)) hit += 1;
    expect(hit / N).toBeGreaterThan(0.17);
    expect(hit / N).toBeLessThan(0.23);
    expect(isSampled(19, 0.2)).toBe(true);
    expect(isSampled(20, 0.2)).toBe(false);
    expect(isSampled(0, 0)).toBe(false);
    expect(isSampled(99, 1)).toBe(true);
  });

  it("não depende da classe: o sorteio só recebe o id da conversa", () => {
    expect(sampleBucketOf.length).toBe(1);
  });
});

describe("nota 1 a 5", () => {
  it("aceita só o número, com keycap e pontuação nas pontas", () => {
    for (const [t, n] of [["1", 1], ["5", 5], [" 4 ", 4], ["4.", 4], ["(3)", 3], ["2!", 2], ["3️⃣", 3], ["5️⃣", 5], ["\n4\n", 4]] as const) {
      expect(parseCsatScore(t)).toBe(n);
    }
  });

  it("fora da escala ou com mais que o número não é nota", () => {
    for (const t of ["0", "6", "7", "10", "45", "4,5", "4.5", "-4", "nota 4", "4 estrelas", "quatro", "", "   ", "👍", "ok", "1 2", null, undefined]) {
      expect(parseCsatScore(t as string | null | undefined)).toBeNull();
    }
  });
});

describe("tempo", () => {
  it("atraso de 5 min: faixa de closedAt termina 5 min atrás e olha 15 min para trás", () => {
    const { from, to } = closedAtRange(NOW, 5, 15 * 60_000);
    expect(to.getTime()).toBe(minutesAgo(5).getTime());
    expect(from.getTime()).toBe(minutesAgo(20).getTime());
  });

  it("janela de resposta de 24 h", () => {
    expect(withinAnswerWindow(hoursAgo(23), NOW, 24)).toBe(true);
    expect(withinAnswerWindow(hoursAgo(24), NOW, 24)).toBe(false);
    expect(withinAnswerWindow(hoursAgo(25), NOW, 24)).toBe(false);
    expect(withinAnswerWindow(null, NOW, 24)).toBe(false);
  });
});

describe("decisão (ordem: opt-out, frequência, janela de 24 h, reaberta)", () => {
  const base = {
    now: NOW,
    config: { minDaysBetweenPerContact: 30, optOutTerms: [] as string[] },
    contactOptedOut: false,
    lastInboundText: "obrigado",
    lastInboundAt: hoursAgo(1),
    lastSentAt: null as Date | null,
    status: "RESOLVED",
  };

  it("tudo em ordem: envia", () => {
    expect(decideCsat(base)).toEqual({ action: "send" });
  });

  it("opt-out do contato ou da última entrada", () => {
    expect(decideCsat({ ...base, contactOptedOut: true })).toEqual({ action: "skip", status: "skipped_optout" });
    expect(decideCsat({ ...base, lastInboundText: "pare de mandar mensagem" })).toEqual({ action: "skip", status: "skipped_optout" });
    expect(decideCsat({ ...base, config: { ...base.config, optOutTerms: ["chega"] }, lastInboundText: "chega" })).toEqual({
      action: "skip",
      status: "skipped_optout",
    });
  });

  it("frequência de 30 dias por contato", () => {
    expect(decideCsat({ ...base, lastSentAt: daysAgo(29) })).toEqual({ action: "skip", status: "skipped_frequency" });
    expect(decideCsat({ ...base, lastSentAt: daysAgo(31) })).toEqual({ action: "send" });
    expect(decideCsat({ ...base, config: { ...base.config, minDaysBetweenPerContact: 0 }, lastSentAt: daysAgo(1) })).toEqual({ action: "send" });
  });

  it("janela de 24 h do WhatsApp (com margem) e sem entrada", () => {
    expect(decideCsat({ ...base, lastInboundAt: hoursAgo(23) })).toEqual({ action: "send" });
    expect(decideCsat({ ...base, lastInboundAt: hoursAgo(24) })).toEqual({ action: "skip", status: "skipped_window" });
    expect(decideCsat({ ...base, lastInboundAt: null })).toEqual({ action: "skip", status: "skipped_window" });
  });

  it("reaberta", () => {
    expect(decideCsat({ ...base, status: "OPEN" })).toEqual({ action: "skip", status: "cancelled_reopened" });
  });

  it("opt-out vence frequência, que vence janela, que vence reaberta", () => {
    const all = { ...base, contactOptedOut: true, lastSentAt: daysAgo(1), lastInboundAt: hoursAgo(30), status: "OPEN" };
    expect(decideCsat(all)).toMatchObject({ status: "skipped_optout" });
    expect(decideCsat({ ...all, contactOptedOut: false, lastInboundText: "oi" })).toMatchObject({ status: "skipped_frequency" });
    expect(decideCsat({ ...all, contactOptedOut: false, lastInboundText: "oi", lastSentAt: null })).toMatchObject({ status: "skipped_window" });
  });
});
