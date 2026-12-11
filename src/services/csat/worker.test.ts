import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));

import { DEFAULT_CSAT_QUESTION } from "@/lib/csat/config";

import { sampleBucketOf } from "./eligibility";
import type { CsatConversationFacts, CsatReservation, CsatStore } from "./store";
import { pickCsatOrgs, processCsat, type CsatDeps, type CsatSendResult } from "./worker";

const NOW = new Date("2026-12-11T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const hoursAgo = (h: number) => minutesAgo(h * 60);

/** Id de conversa que cai (ou não) na amostra de 20%. */
function idWhere(inSample: boolean, tag: string): string {
  for (let i = 0; i < 10_000; i += 1) {
    const id = `${tag}-${i}`;
    if ((sampleBucketOf(id) < 20) === inSample) return id;
  }
  throw new Error("sem id");
}

type Row = CsatReservation & { id: string; sentAt?: Date | null; messageId?: string | null; score?: number | null };

/** Banco em memória: honra organizationId em toda consulta, como o store real. */
function fakeStore(args: {
  configs: Array<{ organizationId: string; value: string }>;
  conversations: CsatConversationFacts[];
  rows?: Row[];
}) {
  const rows: Row[] = [...(args.rows ?? [])];
  const calls = { listConfigRows: 0, listCandidates: 0, loadFacts: 0, other: 0 };
  const candidateArgs: Array<{ organizationId: string; from: Date; to: Date; now: Date }> = [];
  const store: CsatStore = {
    async listConfigRows() {
      calls.listConfigRows += 1;
      return args.configs;
    },
    async listCandidates(a) {
      calls.listCandidates += 1;
      candidateArgs.push({ organizationId: a.organizationId, from: a.from, to: a.to, now: a.now });
      return args.conversations
        .filter(
          (c) =>
            c.organizationId === a.organizationId &&
            c.status === "RESOLVED" &&
            c.closedAt >= a.from &&
            c.closedAt <= a.to &&
            !rows.some((r) => r.conversationId === c.id),
        )
        .map((c) => ({ id: c.id, closedAt: c.closedAt }));
    },
    async loadFacts(org, id) {
      calls.loadFacts += 1;
      return args.conversations.find((c) => c.id === id && c.organizationId === org) ?? null;
    },
    async contactOptedOut(org, contactId) {
      calls.other += 1;
      return rows.some((r) => r.organizationId === org && r.contactId === contactId && r.status === "opted_out");
    },
    async lastSentAt(org, contactId) {
      calls.other += 1;
      const dates = rows.filter((r) => r.organizationId === org && r.contactId === contactId && r.sentAt).map((r) => r.sentAt as Date);
      return dates.length ? new Date(Math.max(...dates.map((d) => d.getTime()))) : null;
    },
    async reserve(r) {
      calls.other += 1;
      if (rows.some((x) => x.conversationId === r.conversationId)) return false;
      rows.push({ ...r, id: `csat-${rows.length}` });
      return true;
    },
    async markSent(org, conv, messageId, sentAt) {
      const r = rows.find((x) => x.organizationId === org && x.conversationId === conv && x.status === "reserved");
      if (r) Object.assign(r, { status: "sent", messageId, sentAt });
    },
    async markFinal(org, conv, status) {
      const r = rows.find((x) => x.organizationId === org && x.conversationId === conv && x.status === "reserved");
      if (r) r.status = status;
    },
    async sweep() {
      return { expired: 0, failed: 0 };
    },
  };
  return { store, rows, calls, candidateArgs };
}

let seq = 0;
function conv(over: Partial<CsatConversationFacts> & { id: string }): CsatConversationFacts {
  seq += 1;
  return {
    organizationId: "org-a",
    contactId: `contact-${seq}`,
    channel: "whatsapp",
    channelId: "ch-1",
    departmentId: "dep-1",
    tabulationId: null,
    waJid: null,
    status: "RESOLVED",
    closedAt: minutesAgo(10),
    lastInboundAt: hoursAgo(1),
    hasInbound: true,
    lastInboundText: "obrigado",
    attendedBy: "ia",
    aiAgentId: null,
    themeId: "tema-1",
    humanUserId: null,
    closedBySource: "user",
    ...over,
  };
}

const ON = JSON.stringify({ enabled: true });
const allowed = async () => ({ allowed: true as const });
const held = async () => ({ allowed: false as const, reason: "stopped" as const, stoppedAt: null, maxHoldMs: 1 });

function makeDeps(store: CsatStore, over: Partial<CsatDeps> = {}) {
  const sent: Array<{ facts: CsatConversationFacts; text: string }> = [];
  const send = vi.fn(async (facts: CsatConversationFacts, text: string): Promise<CsatSendResult> => {
    sent.push({ facts, text });
    return { ok: true, messageId: `msg-${sent.length}` };
  });
  const deps: CsatDeps = { store, send, checkProactive: allowed as unknown as CsatDeps["checkProactive"], ...over };
  return { deps, send, sent };
}

beforeEach(() => {
  seq = 0;
});

describe("desligado = nenhuma consulta nova e nenhum envio", () => {
  it("sem a chave csat.config: só a leitura das chaves; nada de conversa, tabela nova ou envio", async () => {
    const f = fakeStore({ configs: [], conversations: [conv({ id: idWhere(true, "x") })] });
    const { deps, send } = makeDeps(f.store);
    const r = await processCsat(NOW, deps);
    expect(r).toMatchObject({ orgs: 0, candidates: 0, sent: 0 });
    expect(f.calls).toEqual({ listConfigRows: 1, listCandidates: 0, loadFacts: 0, other: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it("chave presente mas desligada, inválida ou com campo desconhecido: igual a ausente", async () => {
    const f = fakeStore({
      configs: [
        { organizationId: "org-a", value: '{"enabled":false}' },
        { organizationId: "org-b", value: "{" },
        { organizationId: "org-c", value: '{"enabled":true,"foo":1}' },
      ],
      conversations: [conv({ id: idWhere(true, "y") })],
    });
    const { deps, send } = makeDeps(f.store);
    await processCsat(NOW, deps);
    expect(f.calls.listCandidates).toBe(0);
    expect(f.calls.loadFacts).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(pickCsatOrgs([{ organizationId: "o", value: ON }])).toHaveLength(1);
  });
});

describe("orçamento de tempo da passada", () => {
  it("estourado o orçamento, para de enviar e deixa o resto para o próximo tick", async () => {
    const convs = [0, 1, 2, 3].map((i) => conv({ id: idWhere(true, `bud-${i}`) }));
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: convs });
    const { deps, send } = makeDeps(f.store);
    let t = 0;
    const r = await processCsat(NOW, deps, 1000, () => (t += 400));
    expect(send.mock.calls.length).toBeLessThan(4);
    expect(r.sent).toBe(send.mock.calls.length);
  });

  it("orçamento esgotado antes da org: nem lista candidatos", async () => {
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [conv({ id: idWhere(true, "bud-x") })] });
    const { deps } = makeDeps(f.store);
    let t = 0;
    await processCsat(NOW, deps, 0, () => (t += 1));
    expect(f.calls.listCandidates).toBe(0);
  });
});

describe("elegibilidade igual para IA e pessoa", () => {
  it("as quatro classes recebem o mesmo tratamento, com o mesmo texto e o mesmo remetente", async () => {
    const classes = ["ia", "ia_pessoa", "pessoa_ia", "pessoa"] as const;
    const convs = classes.map((c, i) => conv({ id: idWhere(true, `cls-${i}`), attendedBy: c }));
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: convs });
    const { deps, sent } = makeDeps(f.store);
    const r = await processCsat(NOW, deps);
    expect(r.sent).toBe(4);
    expect(new Set(sent.map((s) => s.text))).toEqual(new Set([DEFAULT_CSAT_QUESTION]));
    expect(f.rows.map((x) => x.attendedBy).sort()).toEqual([...classes].sort());
    expect(f.rows.every((x) => x.questionVersion === 1 && x.sampleRate === 0.2)).toBe(true);
  });

  it("mesmos fatos, só a classe muda: mesma decisão de pulo para IA e pessoa", async () => {
    const out: Record<string, string[]> = {};
    for (const cls of ["ia", "pessoa"] as const) {
      const c = conv({ id: idWhere(true, "dec"), attendedBy: cls, lastInboundAt: hoursAgo(30) });
      const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [c] });
      await processCsat(NOW, makeDeps(f.store).deps);
      out[cls] = f.rows.map((r) => r.status);
    }
    expect(out.ia).toEqual(["skipped_window"]);
    expect(out.pessoa).toEqual(out.ia);
  });

  it("só automação (nenhum) ou sem entrada do cliente não é pesquisada e não grava linha", async () => {
    const f = fakeStore({
      configs: [{ organizationId: "org-a", value: ON }],
      conversations: [
        conv({ id: idWhere(true, "n1"), attendedBy: "nenhum" }),
        conv({ id: idWhere(true, "n2"), hasInbound: false }),
      ],
    });
    const { deps, send } = makeDeps(f.store);
    await processCsat(NOW, deps);
    expect(send).not.toHaveBeenCalled();
    expect(f.rows).toHaveLength(0);
  });
});

describe("sorteio de 20%", () => {
  it("conversa fora da amostra não gera linha nem consulta de fatos; dentro, sim", async () => {
    const inS = conv({ id: idWhere(true, "in") });
    const outS = conv({ id: idWhere(false, "out") });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [inS, outS] });
    const { deps, sent } = makeDeps(f.store);
    const r = await processCsat(NOW, deps);
    expect(r).toMatchObject({ candidates: 2, sampled: 1, sent: 1 });
    expect(sent.map((s) => s.facts.id)).toEqual([inS.id]);
    expect(f.rows.map((x) => x.conversationId)).toEqual([inS.id]);
    expect(f.calls.loadFacts).toBe(1);
    expect(f.rows[0].sampleBucket).toBe(sampleBucketOf(inS.id));
  });

  it("repetir a passada não muda quem é sorteado nem reenvia", async () => {
    const c = conv({ id: idWhere(true, "rep") });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [c] });
    const { deps, send } = makeDeps(f.store);
    await processCsat(NOW, deps);
    await processCsat(new Date(NOW.getTime() + 60_000), deps);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("atraso de 5 minutos", () => {
  it("só entra conversa encerrada há 5 min ou mais, e no máximo há 20 min", async () => {
    const mk = (tag: string, m: number) => conv({ id: idWhere(true, tag), closedAt: minutesAgo(m) });
    const tooNew = mk("a", 4);
    const ok = mk("b", 6);
    const old = mk("c", 25);
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [tooNew, ok, old] });
    const { deps, sent } = makeDeps(f.store);
    await processCsat(NOW, deps);
    expect(sent.map((s) => s.facts.id)).toEqual([ok.id]);
    expect(f.candidateArgs[0].to.getTime()).toBe(minutesAgo(5).getTime());
  });
});

describe("frequência de 30 dias por contato", () => {
  it("segunda conversa do mesmo contato dentro de 30 dias é pulada (e gravada)", async () => {
    const a = conv({ id: idWhere(true, "fa"), contactId: "same" });
    const b = conv({ id: idWhere(true, "fb"), contactId: "same", closedAt: minutesAgo(9) });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [a, b] });
    const { deps, sent } = makeDeps(f.store);
    await processCsat(NOW, deps);
    expect(sent).toHaveLength(1);
    expect(f.rows.map((r) => r.status).sort()).toEqual(["sent", "skipped_frequency"]);
  });

  it("depois de 30 dias envia de novo", async () => {
    const old: Row = { ...({} as CsatReservation), id: "r0", organizationId: "org-a", conversationId: "old", contactId: "same", status: "answered", sentAt: new Date(NOW.getTime() - 31 * 86_400_000) };
    const a = conv({ id: idWhere(true, "fc"), contactId: "same" });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [a], rows: [old] });
    const { deps, sent } = makeDeps(f.store);
    await processCsat(NOW, deps);
    expect(sent).toHaveLength(1);
  });
});

describe("pulos gravados com o motivo", () => {
  it("janela de 24 h, opt-out e reaberta não enviam", async () => {
    const w = conv({ id: idWhere(true, "pw"), lastInboundAt: hoursAgo(25) });
    const o = conv({ id: idWhere(true, "po"), lastInboundText: "descadastrar" });
    const r = conv({ id: idWhere(true, "pr"), status: "RESOLVED" });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [w, o, r] });
    // A conversa "r" é reaberta entre a varredura e a decisão.
    const origLoad = f.store.loadFacts;
    f.store.loadFacts = async (org, id) => {
      const x = await origLoad(org, id);
      return x && id === r.id ? { ...x, status: "OPEN" } : x;
    };
    const { deps, send } = makeDeps(f.store);
    await processCsat(NOW, deps);
    expect(send).not.toHaveBeenCalled();
    const by = Object.fromEntries(f.rows.map((x) => [x.conversationId, x.status]));
    expect(by[w.id]).toBe("skipped_window");
    expect(by[o.id]).toBe("skipped_optout");
    expect(by[r.id]).toBe("cancelled_reopened");
  });
});

describe("kill switch de envio proativo", () => {
  it("ligado = retido: não envia, grava skipped_proactive_stop e a origem consultada é csat", async () => {
    const c = conv({ id: idWhere(true, "ks") });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [c] });
    const check = vi.fn(held);
    const { deps, send } = makeDeps(f.store, { checkProactive: check as unknown as CsatDeps["checkProactive"] });
    const r = await processCsat(NOW, deps);
    expect(send).not.toHaveBeenCalled();
    expect(r.sent).toBe(0);
    expect(f.rows.map((x) => x.status)).toEqual(["skipped_proactive_stop"]);
    expect(check).toHaveBeenCalledWith({ organizationId: "org-a", origin: "csat" });
  });

  it("retido na última milha (depois da reserva): não fica como enviado", async () => {
    const c = conv({ id: idWhere(true, "ks2") });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [c] });
    const { deps } = makeDeps(f.store, { send: async () => ({ ok: false, held: true, error: "retida" }) });
    await processCsat(NOW, deps);
    expect(f.rows.map((x) => x.status)).toEqual(["skipped_proactive_stop"]);
  });

  it("falha de envio fica failed e nunca reenvia", async () => {
    const c = conv({ id: idWhere(true, "ks3") });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [c] });
    const send = vi.fn(async (): Promise<CsatSendResult> => ({ ok: false, held: false, error: "boom" }));
    const { deps } = makeDeps(f.store, { send });
    await processCsat(NOW, deps);
    await processCsat(NOW, deps);
    expect(f.rows.map((x) => x.status)).toEqual(["failed"]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("idempotência entre réplicas", () => {
  it("quem perde a reserva não envia", async () => {
    const c = conv({ id: idWhere(true, "idem") });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [c] });
    f.store.reserve = async () => false;
    const { deps, send } = makeDeps(f.store);
    await processCsat(NOW, deps);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("isolamento entre orgs", () => {
  it("só a org ligada envia; frequência, opt-out e candidatas não vazam entre orgs", async () => {
    const a = conv({ id: idWhere(true, "isoA"), organizationId: "org-a", contactId: "mesmo-contato" });
    const b = conv({ id: idWhere(true, "isoB"), organizationId: "org-b", contactId: "mesmo-contato" });
    const prior: Row = { ...({} as CsatReservation), id: "r0", organizationId: "org-b", conversationId: "antiga", contactId: "mesmo-contato", status: "opted_out", sentAt: minutesAgo(60) };
    const f = fakeStore({
      configs: [
        { organizationId: "org-a", value: ON },
        { organizationId: "org-b", value: '{"enabled":false}' },
      ],
      conversations: [a, b],
      rows: [prior],
    });
    const { deps, sent } = makeDeps(f.store);
    await processCsat(NOW, deps);
    // org-a envia mesmo com o contato opted_out/recente na org-b; org-b desligada não envia.
    expect(sent.map((s) => s.facts.id)).toEqual([a.id]);
    expect(f.candidateArgs.map((c) => c.organizationId)).toEqual(["org-a"]);
    expect(f.rows.filter((r) => r.organizationId === "org-a").every((r) => r.conversationId === a.id)).toBe(true);
  });

  it("duas orgs ligadas: cada uma com a sua pergunta", async () => {
    const a = conv({ id: idWhere(true, "q1"), organizationId: "org-a" });
    const b = conv({ id: idWhere(true, "q2"), organizationId: "org-b" });
    const f = fakeStore({
      configs: [
        { organizationId: "org-a", value: ON },
        { organizationId: "org-b", value: JSON.stringify({ enabled: true, question: "Nota de 1 a 5? Só o número.", questionVersion: 3 }) },
      ],
      conversations: [a, b],
    });
    const { deps, sent } = makeDeps(f.store);
    await processCsat(NOW, deps);
    const byOrg = Object.fromEntries(sent.map((s) => [s.facts.organizationId, s.text]));
    expect(byOrg["org-a"]).toBe(DEFAULT_CSAT_QUESTION);
    expect(byOrg["org-b"]).toBe("Nota de 1 a 5? Só o número.");
    expect(f.rows.find((r) => r.organizationId === "org-b")?.questionVersion).toBe(3);
  });
});

describe("nada de dado pessoal gravado", () => {
  it("a linha só tem ids, códigos, números e horários; o texto do cliente e o nome não entram", async () => {
    const c = conv({ id: idWhere(true, "pii"), lastInboundText: "meu cpf é 123.456.789-00, joao@exemplo.com" });
    const f = fakeStore({ configs: [{ organizationId: "org-a", value: ON }], conversations: [c] });
    await processCsat(NOW, makeDeps(f.store).deps);
    const row = f.rows[0];
    const json = JSON.stringify(row);
    expect(json).not.toContain("123.456");
    expect(json).not.toContain("joao@");
    expect(json).not.toContain("exemplo");
    for (const [k, v] of Object.entries(row)) {
      if (k === "status") continue;
      expect(typeof v === "string" ? /^[A-Za-z0-9_\-:]+$/.test(v) : true).toBe(true);
    }
    for (const forbidden of ["content", "text", "name", "phone", "email", "reason", "comment"]) {
      expect(Object.keys(row).some((k) => k.toLowerCase().includes(forbidden))).toBe(false);
    }
  });
});
