/**
 * Expediente humano na distribuição: sem configuração = padrão legado
 * (idêntico ao anterior); com configuração do agente = usa a dela.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const convFind = vi.fn();
const userFindMany = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: (...a: unknown[]) => convFind(...a) },
    user: { findMany: (...a: unknown[]) => userFindMany(...a) },
  },
}));

import {
  HUMAN_ATTENDANCE_END_HOUR,
  HUMAN_ATTENDANCE_PRE_END_MINUTES,
  HUMAN_ATTENDANCE_SATURDAY_END_HOUR,
  LEGACY_HUMAN_ATTENDANCE_DEFAULT,
  isHumanAttendanceWindowOpen,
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

describe("humanWindowFromAgentConfig", () => {
  it("sem configuração: null (usa o padrão legado)", () => {
    expect(humanWindowFromAgentConfig(null)).toBeNull();
    expect(humanWindowFromAgentConfig({})).toBeNull();
    expect(
      humanWindowFromAgentConfig({
        inboxPolicy: { humanAttendanceHours: { enabled: false, timezone: "America/Sao_Paulo", weekdays: [] } },
        businessHours: { enabled: true, timezone: "America/Sao_Paulo", weekdays: [] },
        simpleConfig: { businessHours: { enabled: false } },
      }),
    ).toBeNull();
  });

  it("horário do atendente humano (inboxPolicy) vence", () => {
    const cfg = {
      inboxPolicy: { humanAttendanceHours: hours("10:00", "12:00") },
      businessHours: hours("00:00", "23:59"),
    };
    expect(humanWindowFromAgentConfig(cfg, wed(11))).toBe(true);
    expect(humanWindowFromAgentConfig(cfg, wed(15))).toBe(false); // padrão diria aberto
  });

  it("businessHours do agente v2 (simpleConfig) é usado", () => {
    const cfg = { simpleConfig: { name: "x", businessHours: hours("10:00", "12:00") } };
    expect(humanWindowFromAgentConfig(cfg, wed(11))).toBe(true);
    expect(humanWindowFromAgentConfig(cfg, wed(15))).toBe(false);
  });

  it("businessHours da coluna do agente é usado", () => {
    const cfg = { businessHours: hours("10:00", "12:00") };
    expect(humanWindowFromAgentConfig(cfg, wed(11))).toBe(true);
    expect(humanWindowFromAgentConfig(cfg, wed(15))).toBe(false);
    expect(humanWindowFromAgentConfig(cfg, sun(11))).toBe(false);
  });
});

describe("isHumanWindowOpenForConversation", () => {
  beforeEach(() => {
    convFind.mockReset();
    userFindMany.mockReset();
  });

  const conv = (aiAgentConfig: unknown) => ({
    organizationId: "org1",
    channelId: null,
    contact: { phone: null },
    assignedTo: aiAgentConfig ? { type: "AI", aiAgentConfig } : null,
  });

  it("sem configuração: igual ao padrão legado em todos os horários", async () => {
    convFind.mockResolvedValue(conv(null));
    userFindMany.mockResolvedValue([{ aiAgentConfig: { simpleConfig: null, inboxPolicy: null, businessHours: null } }]);
    for (const d of [wed(7), wed(8), wed(15), wed(18, 45), wed(22), sat(10), sat(16), sun(12)]) {
      expect(await isHumanWindowOpenForConversation("c1", d)).toBe(isHumanAttendanceWindowOpen(d));
    }
  });

  it("sem agente na org: padrão legado", async () => {
    convFind.mockResolvedValue(conv(null));
    userFindMany.mockResolvedValue([]);
    expect(await isHumanWindowOpenForConversation("c1", wed(15))).toBe(true);
    expect(await isHumanWindowOpenForConversation("c1", wed(22))).toBe(false);
  });

  it("erro de leitura: padrão legado", async () => {
    convFind.mockRejectedValue(new Error("db"));
    expect(await isHumanWindowOpenForConversation("c1", wed(15))).toBe(true);
  });

  it("com horário configurado no agente da conversa: usa o da org", async () => {
    convFind.mockResolvedValue(
      conv({ simpleConfig: null, inboxPolicy: null, businessHours: hours("10:00", "12:00") }),
    );
    expect(await isHumanWindowOpenForConversation("c1", wed(11))).toBe(true);
    expect(await isHumanWindowOpenForConversation("c1", wed(15))).toBe(false);
    expect(userFindMany).not.toHaveBeenCalled();
  });

  it("conversa sem agente: usa o agente ativo da org", async () => {
    convFind.mockResolvedValue(conv(null));
    userFindMany.mockResolvedValue([
      { aiAgentConfig: { simpleConfig: { businessHours: hours("10:00", "12:00") }, inboxPolicy: null, businessHours: null } },
    ]);
    expect(await isHumanWindowOpenForConversation("c1", wed(15))).toBe(false);
    expect(await isHumanWindowOpenForConversation("c1", wed(11))).toBe(true);
  });
});
