/**
 * Merge manual do operador com contato de visitante do webchat: a sessão do
 * widget acompanha o contato que fica e o visitante passa a ser "dono" dele
 * (`webchatVisitorId`), senão a próxima mensagem abriria um contato novo
 * (o widget só usa o contato nascido na sessão).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  calls: [] as { op: string; args: unknown }[],
  contacts: new Map<string, { id: string; webchatVisitorId: string | null; externalId?: string | null }>(),
  optOuts: new Map<string, Record<string, unknown>>(),
  probeError: null as unknown,
}));

vi.mock("@/lib/conversation-last-message", () => ({ carryContactLastMessage: vi.fn(async () => {}) }));
vi.mock("@/lib/prisma", () => {
  // Qualquer modelo/método do tx: registra a chamada e devolve vazio.
  const tx = new Proxy(
    {},
    {
      get: (_t, model: string) =>
        new Proxy(
          {},
          {
            get: (_m, method: string) => async (args: unknown) => {
              h.calls.push({ op: `${model}.${method}`, args });
              if (method === "findMany") return [];
              if (model === "contactProactiveOptOut" && method === "findFirst") {
                const w = (args as { where: { contactId: string } }).where;
                return h.optOuts.get(w.contactId) ?? null;
              }
              if (method === "findUnique" || method === "findFirst") return null;
              return { count: 0 };
            },
          },
        ),
    },
  );
  return {
    prisma: {
      contact: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => h.contacts.get(where.id) ?? null),
      },
      contactProactiveOptOut: {
        findFirst: vi.fn(async () => {
          h.calls.push({ op: "probe.contactProactiveOptOut.findFirst", args: null });
          if (h.probeError) throw h.probeError;
          return null;
        }),
      },
      $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    },
  };
});

import { mergeContacts } from "@/services/merge-contacts";

beforeEach(() => {
  h.calls.length = 0;
  h.contacts.clear();
  h.optOuts.clear();
  h.probeError = null;
});

describe("mergeContacts × webchat", () => {
  it("removido era do visitante e o que fica não tem: o visitante passa a ser dono do que fica", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-visit", { id: "ct-visit", webchatVisitorId: "wv_1" });
    const res = await mergeContacts("ct-keep", "ct-visit");
    expect(res.ok).toBe(true);
    const ops = h.calls.map((c) => c.op);
    const sessions = ops.indexOf("webchatSession.updateMany");
    const updates = h.calls.filter((c) => c.op === "contact.update").map((c) => c.args);
    expect(updates).toEqual([
      { where: { id: "ct-visit" }, data: { webchatVisitorId: null } },
      { where: { id: "ct-keep" }, data: { webchatVisitorId: "wv_1" } },
    ]);
    expect(sessions).toBeGreaterThanOrEqual(0);
    // Libera o unique antes de gravar no que fica, e tudo antes do delete.
    expect(ops.lastIndexOf("contact.update")).toBeLessThan(ops.indexOf("contact.delete"));
  });

  it("o que fica já é de outro visitante: não mexe no webchatVisitorId", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: "wv_a" });
    h.contacts.set("ct-visit", { id: "ct-visit", webchatVisitorId: "wv_b" });
    await mergeContacts("ct-keep", "ct-visit");
    expect(h.calls.filter((c) => c.op === "contact.update")).toEqual([]);
  });
  it("v2: contexto/timeline acompanham e o externalId do removido passa para o que fica", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null, externalId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null, externalId: "ext-1" });
    await mergeContacts("ct-keep", "ct-rm");
    const ops = h.calls.map((c) => c.op);
    expect(h.calls).toContainEqual({
      op: "webchatEvent.updateMany",
      args: { where: { contactId: "ct-rm" }, data: { contactId: "ct-keep" } },
    });
    expect(ops).toContain("webchatLiveContext.findMany");
    expect(h.calls.filter((c) => c.op === "contact.update").map((c) => c.args)).toEqual([
      { where: { id: "ct-rm" }, data: { externalId: null } },
      { where: { id: "ct-keep" }, data: { externalId: "ext-1" } },
    ]);
    expect(ops.lastIndexOf("contact.update")).toBeLessThan(ops.indexOf("contact.delete"));
  });

  it("v2: os dois têm externalId -> fica o do keep", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null, externalId: "ext-k" });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null, externalId: "ext-r" });
    await mergeContacts("ct-keep", "ct-rm");
    expect(h.calls.filter((c) => c.op === "contact.update")).toEqual([]);
  });

  it("desfecho do negócio acompanha o contato que fica, antes do delete", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null });
    await mergeContacts("ct-keep", "ct-rm");
    expect(h.calls).toContainEqual({
      op: "dealConversationOutcome.updateMany",
      args: { where: { contactId: "ct-rm" }, data: { contactId: "ct-keep" } },
    });
    const ops = h.calls.map((c) => c.op);
    expect(ops.indexOf("dealConversationOutcome.updateMany")).toBeLessThan(ops.indexOf("contact.delete"));
  });

  it("histórico do CSAT (opt-out, envio, nota) acompanha o contato que fica, antes do delete", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null });
    await mergeContacts("ct-keep", "ct-rm");
    expect(h.calls).toContainEqual({
      op: "conversationCsat.updateMany",
      args: { where: { contactId: "ct-rm" }, data: { contactId: "ct-keep" } },
    });
    const ops = h.calls.map((c) => c.op);
    expect(ops.indexOf("conversationCsat.updateMany")).toBeLessThan(ops.indexOf("contact.delete"));
  });

  it("opt-out de proativas: sem registro no que fica, o registro do removido passa para ele, antes do delete", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null });
    h.optOuts.set("ct-rm", { id: "oo-rm", contactId: "ct-rm", active: true, optedOutAt: new Date("2026-12-01T00:00:00Z") });
    await mergeContacts("ct-keep", "ct-rm");
    expect(h.calls).toContainEqual({ op: "contactProactiveOptOut.update", args: { where: { id: "oo-rm" }, data: { contactId: "ct-keep" } } });
    const ops = h.calls.map((c) => c.op);
    expect(ops.indexOf("contactProactiveOptOut.update")).toBeLessThan(ops.indexOf("contact.delete"));
  });

  it("opt-out de proativas: o removido bloqueado e o que fica liberado -> o que fica passa a bloqueado", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null });
    h.optOuts.set("ct-rm", { id: "oo-rm", contactId: "ct-rm", active: true, optedOutAt: new Date("2026-12-01T00:00:00Z"), source: "ai", revokedAt: null, organizationId: "org-1", createdAt: new Date(), updatedAt: new Date() });
    h.optOuts.set("ct-keep", { id: "oo-keep", contactId: "ct-keep", active: false, optedOutAt: new Date("2026-11-01T00:00:00Z"), source: "human", revokedAt: new Date("2026-11-02T00:00:00Z"), organizationId: "org-1", createdAt: new Date(), updatedAt: new Date() });
    await mergeContacts("ct-keep", "ct-rm");
    const upd = h.calls.find((c) => c.op === "contactProactiveOptOut.update");
    expect(upd?.args).toMatchObject({ where: { id: "oo-keep" }, data: { active: true, source: "ai", optedOutAt: new Date("2026-12-01T00:00:00Z") } });
  });

  it("opt-out de proativas: os dois bloqueados -> fica a data mais antiga", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null });
    h.optOuts.set("ct-rm", { id: "oo-rm", contactId: "ct-rm", active: true, optedOutAt: new Date("2026-10-01T00:00:00Z") });
    h.optOuts.set("ct-keep", { id: "oo-keep", contactId: "ct-keep", active: true, optedOutAt: new Date("2026-12-01T00:00:00Z") });
    await mergeContacts("ct-keep", "ct-rm");
    expect(h.calls).toContainEqual({ op: "contactProactiveOptOut.update", args: { where: { id: "oo-keep" }, data: { optedOutAt: new Date("2026-10-01T00:00:00Z") } } });
  });

  it("opt-out de proativas: sem registro em nenhum dos dois -> nada é gravado", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null });
    await mergeContacts("ct-keep", "ct-rm");
    expect(h.calls.filter((c) => c.op === "contactProactiveOptOut.update")).toEqual([]);
  });

  it("opt-out de proativas: tabela ausente (migração não aplicada) -> a fusão segue e não consulta a tabela dentro da transação", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null });
    h.optOuts.set("ct-rm", { id: "oo-rm", contactId: "ct-rm", active: true, optedOutAt: new Date("2026-12-01T00:00:00Z") });
    h.probeError = Object.assign(new Error("The table `contact_proactive_optouts` does not exist"), { code: "P2021" });
    const res = await mergeContacts("ct-keep", "ct-rm");
    expect(res.ok).toBe(true);
    const ops = h.calls.map((c) => c.op);
    expect(ops).toContain("contact.delete");
    expect(ops.filter((o) => o.startsWith("contactProactiveOptOut."))).toEqual([]);
  });

  it("opt-out de proativas: outro erro ao conferir a tabela não é engolido (não apaga o registro pela cascata)", async () => {
    h.contacts.set("ct-keep", { id: "ct-keep", webchatVisitorId: null });
    h.contacts.set("ct-rm", { id: "ct-rm", webchatVisitorId: null });
    h.probeError = new Error("db down");
    await expect(mergeContacts("ct-keep", "ct-rm")).rejects.toThrow("db down");
    expect(h.calls.map((c) => c.op)).not.toContain("contact.delete");
  });
});
