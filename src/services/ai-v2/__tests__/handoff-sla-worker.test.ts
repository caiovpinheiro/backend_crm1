import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Alerta de prazo da transferência: desligado por padrão, um aviso por
 * conversa, reserva atômica, sem sobreposição de passadas e isolado por org.
 * Banco em memória; o envio é um gravador. Sem regra de produto.
 */

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import {
  HANDOFF_SLA_RETRY_MS,
  processHandoffSla,
  runHandoffSlaGuarded,
  slaStillPending,
  type SlaConversationFacts,
  type SlaDeps,
  type SlaPush,
  type SlaRow,
} from "../handoff-sla-worker";
import { handoffSlaMinutes, handoffTurnRecord } from "../handoff-outcome";

type Row = SlaRow & { alertedAt: Date | null; armed: boolean };

const T0 = new Date("2026-12-11T12:00:00Z");
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

function world() {
  const rows: Row[] = [];
  const facts = new Map<string, SlaConversationFacts>();
  const slaByAgent = new Map<string, { minutes: number; notify?: "admins" | "department" } | null>();
  const admins: Record<string, string[]> = { "org-a": ["adm-a"], "org-b": ["adm-b"] };
  const members: Record<string, string[]> = { "dep-a": ["m-a1", "m-a2"] };
  const pushes: Array<{ org: string; users: string[]; payload: SlaPush }> = [];
  const state = { pushFails: false, delay: false };

  const add = (r: Partial<Row> & { id: string; organizationId: string; conversationId: string; agentId: string }) => {
    rows.push({ handoffAt: min(-20), dueAt: min(-5), alertedAt: null, armed: true, ...r });
    if (!facts.has(r.conversationId)) {
      facts.set(r.conversationId, { status: "OPEN", number: 7, departmentId: null, humanReplied: false, assignedToAi: false });
    }
    if (!slaByAgent.has(r.agentId)) slaByAgent.set(r.agentId, { minutes: 15, notify: "admins" });
  };

  const deps: SlaDeps = {
    async listDue(now, limit) {
      return rows.filter((r) => r.armed && !r.alertedAt && r.dueAt <= now).slice(0, limit);
    },
    async loadSla(row) {
      return slaByAgent.get(row.agentId) ?? null;
    },
    async conversation(row) {
      return facts.get(row.conversationId) ?? null;
    },
    async disarm(row) {
      const r = rows.find((x) => x.id === row.id);
      if (r && !r.alertedAt) r.armed = false;
    },
    async claim(row, now) {
      if (state.delay) await new Promise((res) => setTimeout(res, 5));
      const r = rows.find((x) => x.id === row.id);
      // Atômico como o updateMany: confere e grava sem ceder o turno entre os dois.
      if (!r || !r.armed || r.alertedAt || r.dueAt > now) return false;
      r.alertedAt = now;
      return true;
    },
    async release(row, retryAt) {
      const r = rows.find((x) => x.id === row.id);
      if (r?.alertedAt) {
        r.alertedAt = null;
        r.dueAt = retryAt;
      }
    },
    async recipients(row, notify, departmentId) {
      if (notify === "department" && departmentId && members[departmentId]) return members[departmentId];
      return admins[row.organizationId] ?? [];
    },
    async push(org, users, payload) {
      if (state.pushFails) throw new Error("push fora do ar");
      pushes.push({ org, users, payload });
    },
  };
  return { rows, facts, slaByAgent, pushes, deps, state, add };
}

describe("alerta de prazo da transferência", () => {
  let w: ReturnType<typeof world>;
  beforeEach(() => {
    w = world();
  });

  it("padrão desligado: sem conversa armada nada é lido além da lista e nada é enviado", async () => {
    const res = await processHandoffSla(T0, w.deps);
    expect(res).toEqual({ scanned: 0, alerted: 0, skipped: 0, failed: 0 });
    expect(w.pushes).toHaveLength(0);
  });

  it("opção desligada na config (ou agente removido) depois de armar: não avisa e tira da fila", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    w.slaByAgent.set("ag1", null);
    await processHandoffSla(T0, w.deps);
    expect(w.pushes).toHaveLength(0);
    expect(w.rows[0].armed).toBe(false);
  });

  it("vencida e sem resposta humana: um aviso interno aos administradores da org", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    const res = await processHandoffSla(T0, w.deps);
    expect(res.alerted).toBe(1);
    expect(w.pushes).toHaveLength(1);
    expect(w.pushes[0]).toMatchObject({ org: "org-a", users: ["adm-a"] });
    expect(w.pushes[0].payload.url).toBe("/inbox?c=7");
    expect(w.pushes[0].payload.data).toMatchObject({ kind: "handoff_sla_alert", conversationId: "c1" });
  });

  it("ainda no prazo: não avisa", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1", dueAt: min(10) });
    await processHandoffSla(T0, w.deps);
    expect(w.pushes).toHaveLength(0);
  });

  it("uma vez por conversa: segunda passada não repete", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    await processHandoffSla(T0, w.deps);
    await processHandoffSla(min(30), w.deps);
    expect(w.pushes).toHaveLength(1);
  });

  it("duas passadas concorrentes sobre a mesma conversa = 1 alerta (reserva atômica)", async () => {
    w.state.delay = true;
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    const [a, b] = await Promise.all([processHandoffSla(T0, w.deps), processHandoffSla(T0, w.deps)]);
    expect(a.alerted + b.alerted).toBe(1);
    expect(a.skipped + b.skipped).toBe(1);
    expect(w.pushes).toHaveLength(1);
  });

  it("passadas não se sobrepõem: o tick seguinte é pulado enquanto a anterior roda", async () => {
    w.state.delay = true;
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    const first = runHandoffSlaGuarded(T0, w.deps);
    const second = await runHandoffSlaGuarded(T0, w.deps);
    expect(second).toBeNull();
    expect((await first)?.alerted).toBe(1);
    expect(w.pushes).toHaveLength(1);
    // Depois que terminou, a próxima passada roda de novo.
    expect(await runHandoffSlaGuarded(T0, w.deps)).not.toBeNull();
  });

  it("pessoa já respondeu, conversa encerrada ou de volta com a IA: não avisa", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    w.add({ id: "s2", organizationId: "org-a", conversationId: "c2", agentId: "ag1" });
    w.add({ id: "s3", organizationId: "org-a", conversationId: "c3", agentId: "ag1" });
    w.facts.set("c1", { ...w.facts.get("c1")!, humanReplied: true });
    w.facts.set("c2", { ...w.facts.get("c2")!, status: "RESOLVED" });
    w.facts.set("c3", { ...w.facts.get("c3")!, assignedToAi: true });
    const res = await processHandoffSla(T0, w.deps);
    expect(res).toMatchObject({ alerted: 0, skipped: 3 });
    expect(w.pushes).toHaveLength(0);
    expect(slaStillPending(null)).toBe(false);
  });

  it("notify=department: equipe do departamento da conversa; sem membros, cai nos administradores", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    w.add({ id: "s2", organizationId: "org-a", conversationId: "c2", agentId: "ag1" });
    w.slaByAgent.set("ag1", { minutes: 15, notify: "department" });
    w.facts.set("c1", { ...w.facts.get("c1")!, departmentId: "dep-a" });
    w.facts.set("c2", { ...w.facts.get("c2")!, departmentId: "dep-vazio" });
    await processHandoffSla(T0, w.deps);
    const byConv = Object.fromEntries(w.pushes.map((p) => [p.payload.data.conversationId as string, p.users]));
    expect(byConv).toEqual({ c1: ["m-a1", "m-a2"], c2: ["adm-a"] });
  });

  it("cross-org: cada linha avisa só quem é da org dela", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag-a" });
    w.add({ id: "s2", organizationId: "org-b", conversationId: "c2", agentId: "ag-b" });
    await processHandoffSla(T0, w.deps);
    const byConv = Object.fromEntries(w.pushes.map((p) => [p.payload.data.conversationId as string, { org: p.org, users: p.users }]));
    expect(byConv.c1).toEqual({ org: "org-a", users: ["adm-a"] });
    expect(byConv.c2).toEqual({ org: "org-b", users: ["adm-b"] });
  });

  it("falha ao notificar: devolve a reserva com novo prazo e tenta de novo depois", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    w.state.pushFails = true;
    const res = await processHandoffSla(T0, w.deps);
    expect(res).toMatchObject({ alerted: 0, failed: 1 });
    expect(w.rows[0].alertedAt).toBeNull();
    expect(w.rows[0].dueAt.getTime()).toBe(T0.getTime() + HANDOFF_SLA_RETRY_MS);
    w.state.pushFails = false;
    await processHandoffSla(min(10), w.deps);
    expect(w.pushes).toHaveLength(1);
  });

  it("erro numa linha não impede as outras", async () => {
    w.add({ id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1" });
    w.add({ id: "s2", organizationId: "org-a", conversationId: "c2", agentId: "ag1" });
    const original = w.deps.conversation;
    w.deps.conversation = async (row) => {
      if (row.id === "s1") throw new Error("banco");
      return original(row);
    };
    const res = await processHandoffSla(T0, w.deps);
    expect(res).toMatchObject({ failed: 1, alerted: 1 });
  });
});

describe("o que o registro diz depois da transferência", () => {
  const failedQueued = { ok: false as const, error: "handoff_failed", queued: true, keptWithAi: false };
  const failedKept = { ok: false as const, error: "handoff_failed", queued: false, keptWithAi: true };

  it("sucesso: transferiu, dono pessoa", () => {
    expect(handoffTurnRecord({ ok: true })).toEqual({ ok: true, handoff: true, owner: "pessoa" });
  });
  it("falha com fila: sem handoff nem ok, dono pessoa, código handoff_failed", () => {
    expect(handoffTurnRecord(failedQueued)).toEqual({ ok: false, handoff: false, owner: "pessoa", error: "handoff_failed" });
  });
  it("falha sem rota humana: a IA segue (dono agente)", () => {
    expect(handoffTurnRecord(failedKept)).toEqual({ ok: false, handoff: false, owner: "agente", error: "handoff_failed" });
  });

  const dest = { type: "department" as const };
  const withSla = (slaAlert?: unknown) => ({ handoff: { defaultDestination: dest, message: "", slaAlert } }) as never;
  it("alerta só com a opção ligada, para equipe humana (ou fila), nunca para agente de IA", () => {
    expect(handoffSlaMinutes(withSla(), dest, { ok: true })).toBeUndefined();
    expect(handoffSlaMinutes(withSla({}), dest, { ok: true })).toBeUndefined();
    expect(handoffSlaMinutes(withSla({ minutes: 0 }), dest, { ok: true })).toBeUndefined();
    expect(handoffSlaMinutes(withSla({ minutes: 15 }), dest, { ok: true })).toBe(15);
    expect(handoffSlaMinutes(withSla({ minutes: 15 }), dest, failedQueued)).toBe(15);
    expect(handoffSlaMinutes(withSla({ minutes: 15 }), dest, failedKept)).toBeUndefined();
    expect(handoffSlaMinutes(withSla({ minutes: 15 }), { type: "ai_agent" }, { ok: true })).toBeUndefined();
  });
});
