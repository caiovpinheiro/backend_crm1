/**
 * Expediente humano na distribuição: OPT-IN por `inboxPolicy.queueWindowSource`.
 * Sem a chave (ou 'legacy') = padrão legado, idêntico ao main, mesmo com
 * horários preenchidos no agente.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const userFind = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => userFind(...a) },
  },
}));

import {
  HUMAN_ATTENDANCE_END_HOUR,
  HUMAN_ATTENDANCE_PRE_END_MINUTES,
  HUMAN_ATTENDANCE_SATURDAY_END_HOUR,
  LEGACY_HUMAN_ATTENDANCE_DEFAULT,
  isHumanAttendanceWindowOpen,
  normalizeQueueWindowSource,
} from "@/services/ai/human-queue-policy";
import {
  humanWindowFromAgentConfig,
  isHumanWindowOpenForConversation,
} from "../human-window";

// Quarta 2026-12-09, horário de Brasília (UTC-3).
const wed = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 9, h + 3, m));
// Sábado 2026-12-12.
const sat = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 12, h + 3, m));
// Domingo 2026-12-13.
const sun = (h: number) => new Date(Date.UTC(2026, 11, 13, h + 3, 0));

const hours = (start: string, end: string) => ({
  enabled: true,
  timezone: "America/Sao_Paulo",
  weekdays: [1, 2, 3, 4, 5].map((day) => ({ day, start, end })),
});

describe("padrão legado (constante única)", () => {
  it("mantém os valores que estavam em produção", () => {
    expect(LEGACY_HUMAN_ATTENDANCE_DEFAULT).toEqual({
      timezone: "America/Sao_Paulo",
      weekdayStartHour: 8,
      weekdayEndHour: 19,
      saturdayStartHour: 9,
      saturdayEndHour: 16,
      preEndMinutes: 30,
    });
    expect(HUMAN_ATTENDANCE_END_HOUR).toBe(19);
    expect(HUMAN_ATTENDANCE_SATURDAY_END_HOUR).toBe(16);
    expect(HUMAN_ATTENDANCE_PRE_END_MINUTES).toBe(30);
  });

  it("janela padrão: seg-sex 8h-19h (pausa 30 min), sáb 9h-16h, dom fechado", () => {
    expect(isHumanAttendanceWindowOpen(wed(7, 59))).toBe(false);
    expect(isHumanAttendanceWindowOpen(wed(8))).toBe(true);
    expect(isHumanAttendanceWindowOpen(wed(18, 29))).toBe(true);
    expect(isHumanAttendanceWindowOpen(wed(18, 30))).toBe(false);
    expect(isHumanAttendanceWindowOpen(sat(9))).toBe(true);
    expect(isHumanAttendanceWindowOpen(sat(15, 29))).toBe(true);
    expect(isHumanAttendanceWindowOpen(sat(15, 30))).toBe(false);
    expect(isHumanAttendanceWindowOpen(sun(12))).toBe(false);
  });
});

const src = (queueWindowSource: unknown, extra: Record<string, unknown> = {}) => ({
  inboxPolicy: { queueWindowSource, humanAttendanceHours: hours("10:00", "12:00") },
  simpleConfig: { name: "x", tone: "t", businessHours: hours("13:00", "15:00") },
  businessHours: hours("16:00", "17:00"),
  ...extra,
});

describe("normalizeQueueWindowSource (validação da chave)", () => {
  it("aceita só os valores conhecidos; o resto vira legacy", () => {
    expect(normalizeQueueWindowSource("inbox_policy")).toBe("inbox_policy");
    expect(normalizeQueueWindowSource("agent_business_hours")).toBe("agent_business_hours");
    expect(normalizeQueueWindowSource("legacy")).toBe("legacy");
    for (const v of [undefined, null, "", "foo", 1, {}, "INBOX_POLICY"]) {
      expect(normalizeQueueWindowSource(v)).toBe("legacy");
    }
  });
});

describe("humanWindowFromAgentConfig", () => {
  it("sem opt-in (ausente, legacy ou inválido): null = legado, mesmo com horários preenchidos", () => {
    expect(humanWindowFromAgentConfig(null)).toBeNull();
    expect(humanWindowFromAgentConfig({})).toBeNull();
    for (const v of [undefined, null, "legacy", "xyz"]) {
      expect(humanWindowFromAgentConfig(src(v), wed(11))).toBeNull();
    }
    expect(
      humanWindowFromAgentConfig({ simpleConfig: { businessHours: hours("10:00", "12:00") } }, wed(11)),
    ).toBeNull();
  });

  it("inbox_policy: usa humanAttendanceHours (sem pausa pré-fim)", () => {
    const cfg = src("inbox_policy");
    expect(humanWindowFromAgentConfig(cfg, wed(11))).toBe(true);
    expect(humanWindowFromAgentConfig(cfg, wed(11, 59))).toBe(true);
    expect(humanWindowFromAgentConfig(cfg, wed(12))).toBe(false);
    expect(humanWindowFromAgentConfig(cfg, wed(15))).toBe(false);
  });

  it("inbox_policy sem faixas: legado (null)", () => {
    expect(humanWindowFromAgentConfig({ inboxPolicy: { queueWindowSource: "inbox_policy" } }, wed(11))).toBeNull();
  });

  it("agent_business_hours: usa o v2 (simpleConfig), com feriado fechado", () => {
    const cfg = src("agent_business_hours");
    expect(humanWindowFromAgentConfig(cfg, wed(14))).toBe(true);
    expect(humanWindowFromAgentConfig(cfg, wed(11))).toBe(false);
    const holiday = src("agent_business_hours", {
      simpleConfig: { name: "x", tone: "t", businessHours: { ...hours("00:00", "23:59"), holidaysClosed: true } },
    });
    // Natal (25/12/2026, sexta): fechado por feriado.
    expect(humanWindowFromAgentConfig(holiday, new Date(Date.UTC(2026, 11, 25, 15, 0)))).toBe(false);
    expect(humanWindowFromAgentConfig(holiday, wed(11))).toBe(true);
  });

  it("agent_business_hours sem v2: coluna do agente; sem nada: legado", () => {
    const cfg = { inboxPolicy: { queueWindowSource: "agent_business_hours" }, businessHours: hours("16:00", "17:00") };
    expect(humanWindowFromAgentConfig(cfg, wed(16, 30))).toBe(true);
    expect(humanWindowFromAgentConfig(cfg, wed(11))).toBe(false);
    expect(humanWindowFromAgentConfig({ inboxPolicy: { queueWindowSource: "agent_business_hours" } }, wed(11))).toBeNull();
  });
});

describe("isHumanWindowOpenForConversation (agente já conhecido)", () => {
  beforeEach(() => userFind.mockReset());
  const agent = (cfg: unknown) => ({ type: "AI", aiAgentConfig: cfg });

  it("sem agente conhecido: legado, sem ler o banco", async () => {
    expect(await isHumanWindowOpenForConversation(null, wed(15))).toBe(true);
    expect(await isHumanWindowOpenForConversation(undefined, wed(22))).toBe(false);
    expect(userFind).not.toHaveBeenCalled();
  });

  it("lê SÓ o agente informado (sem 'primeiro agente ativo da org')", async () => {
    userFind.mockResolvedValue(agent(src("inbox_policy")));
    await isHumanWindowOpenForConversation("ai1", wed(11));
    expect(userFind).toHaveBeenCalledTimes(1);
    expect(userFind.mock.calls[0][0].where).toEqual({ id: "ai1" });
  });

  it("erro de leitura, usuário humano ou sem config: legado", async () => {
    userFind.mockRejectedValue(new Error("db"));
    expect(await isHumanWindowOpenForConversation("ai1", wed(15))).toBe(true);
    userFind.mockResolvedValue({ type: "HUMAN", aiAgentConfig: src("inbox_policy") });
    expect(await isHumanWindowOpenForConversation("u1", wed(15))).toBe(true);
    userFind.mockResolvedValue(null);
    expect(await isHumanWindowOpenForConversation("ai1", wed(15))).toBe(true);
  });

  it("com opt-in inbox_policy: usa a janela do agente", async () => {
    userFind.mockResolvedValue(agent(src("inbox_policy")));
    expect(await isHumanWindowOpenForConversation("ai1", wed(11))).toBe(true);
    expect(await isHumanWindowOpenForConversation("ai1", wed(15))).toBe(false);
  });

  it("agente com businessHours v2 ligado e SEM opt-in = legado minuto a minuto numa semana", async () => {
    userFind.mockResolvedValue(
      agent({
        simpleConfig: { name: "x", tone: "t", businessHours: hours("10:00", "12:00") },
        inboxPolicy: { humanAttendanceHours: hours("10:00", "12:00") },
        businessHours: hours("10:00", "12:00"),
      }),
    );
    const start = Date.UTC(2026, 11, 7, 3, 0); // seg 00:00 Brasília
    let open = 0;
    for (let i = 0; i < 7 * 24 * 60; i += 1) {
      const d = new Date(start + i * 60_000);
      const legacy = isHumanAttendanceWindowOpen(d);
      if (legacy) open += 1;
      expect(await isHumanWindowOpenForConversation("ai1", d)).toBe(legacy);
    }
    expect(open).toBeGreaterThan(0);
  });
});
