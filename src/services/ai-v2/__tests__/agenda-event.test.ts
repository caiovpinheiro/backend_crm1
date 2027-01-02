import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({ rows: [] as Row[] }));

// Banco simulado com as duas garantias reais: chave única e um aberto por conversa e tipo.
vi.mock("@/lib/prisma", () => {
  const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);
  return {
    prisma: {
      deal: { findUnique: async () => ({ stageId: "st-1" }) },
      aIV2ScheduledSend: {
        findFirst: async ({ where }: { where: Row }) => state.rows.find((r) => matches(r, where)) ?? null,
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          const hit = state.rows.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        },
        create: async ({ data }: { data: Row }) => {
          const open = (r: Row) => ["PENDING", "SENDING"].includes(r.status as string);
          if (state.rows.some((r) => r.idempotencyKey === data.idempotencyKey
            || (open(r) && r.conversationId === data.conversationId && r.kind === data.kind))) {
            throw Object.assign(new Error("unique"), { code: "P2002" });
          }
          state.rows.push({ ...data });
          return { id: data.id as string };
        },
      },
    },
  };
});
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: Row) => ({ ...d, organizationId: "org-1" }) }));

import { createEventSend, eventDueAt, questionEventKey, stepEventKey } from "../agenda-event";

const NOW = new Date("2027-01-05T03:00:00.000Z"); // 00h em São Paulo
const config = {
  autoSend: { sendWindow: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: "09:00", end: "18:00" })) },
  businessHours: null,
} as never;
const base = {
  conversationId: "c1",
  contactId: "ct-1",
  agentId: "ag-1",
  agentUserId: "ai-1",
  dealId: "d1",
  reason: "devolvido para ajuste",
  config,
  lastInboundAt: null,
  now: NOW,
};

beforeEach(() => {
  state.rows = [];
});

describe("createEventSend", () => {
  it("repetido com a mesma chave grava uma linha só", async () => {
    const key = stepEventKey({ conversationId: "c1", stepId: "s1", noteId: "n1", now: NOW, timeZone: "America/Sao_Paulo" });
    expect(key).toBe("evt:c1:s1:n1");
    const a = await createEventSend({ ...base, key });
    const b = await createEventSend({ ...base, key });
    expect(a.ok && b.ok).toBe(true);
    expect(b).toMatchObject({ deduped: true, id: (a as { id: string }).id });
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ kind: "event", status: "PENDING", dealStageIdAtCreate: "st-1", reason: "devolvido para ajuste" });
    // Já enviado: a mesma chave continua sem repetir.
    state.rows[0].status = "SENT";
    await createEventSend({ ...base, key });
    expect(state.rows).toHaveLength(1);
  });

  it("não substitui o retorno combinado pendente", async () => {
    state.rows.push({ id: "r1", conversationId: "c1", kind: "scheduled", status: "PENDING", idempotencyKey: "sched:c1:t1" });
    const r = await createEventSend({ ...base, key: "evt:c1:s1:n1" });
    expect(r.ok).toBe(true);
    expect(state.rows[0].status).toBe("PENDING");
    expect(state.rows).toHaveLength(2);
  });

  it("evento novo substitui o pendente; com o anterior saindo, não grava", async () => {
    await createEventSend({ ...base, key: "k1" });
    await createEventSend({ ...base, key: "k2" });
    expect(state.rows.map((r) => [r.idempotencyKey, r.status])).toEqual([["k1", "CANCELLED"], ["k2", "PENDING"]]);
    state.rows[1].status = "SENDING";
    expect(await createEventSend({ ...base, key: "k3" })).toEqual({ ok: false, error: "event_busy" });
  });

  const answer = (n: number) => ({ key: questionEventKey(`t${n}`), reason: `dúvida ${n}`, resumeContext: `Resposta da equipe: resposta ${n}` });

  it("D3 duas respostas da equipe ficam num evento só, na ordem", async () => {
    await createEventSend({ ...base, ...answer(1) });
    await createEventSend({ ...base, ...answer(2) });
    const open = state.rows.filter((r) => r.status === "PENDING");
    expect(open).toHaveLength(1);
    expect(open[0].resumeContext).toBe("Resposta da equipe: resposta 1\nResposta da equipe: resposta 2");
    expect(open[0].reason).toContain("dúvida 1");
  });

  it("D3 evento de outro gatilho que substitui o da dúvida leva a resposta", async () => {
    await createEventSend({ ...base, ...answer(1) });
    await createEventSend({ ...base, key: "evt:c1:s1:n1" });
    const open = state.rows.filter((r) => r.status === "PENDING");
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ idempotencyKey: "evt:c1:s1:n1", resumeContext: "Resposta da equipe: resposta 1" });
    expect(open[0].reason).toContain("devolvido para ajuste");
  });

  it("sem nota, uma chave por dia no fuso do agente", () => {
    expect(stepEventKey({ conversationId: "c1", stepId: "s1", now: NOW, timeZone: "America/Sao_Paulo" })).toBe("evt:c1:s1:2027-01-05");
    expect(stepEventKey({ conversationId: "c1", stepId: "s1", now: new Date("2027-01-05T02:00:00Z"), timeZone: "America/Sao_Paulo" })).toBe("evt:c1:s1:2027-01-04");
    expect(questionEventKey("t1")).toBe("evt:question:t1");
  });

  it("sai já com a pessoa na conversa; senão na próxima janela", () => {
    expect(eventDueAt({ now: NOW, lastInboundAt: new Date(NOW.getTime() - 30 * 60_000), config })).toEqual(NOW);
    expect(eventDueAt({ now: NOW, lastInboundAt: new Date(NOW.getTime() - 61 * 60_000), config }).toISOString()).toBe("2027-01-05T12:00:00.000Z");
  });
});
