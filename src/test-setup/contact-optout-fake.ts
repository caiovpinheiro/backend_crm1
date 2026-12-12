/**
 * Banco em memória só para `contact_proactive_optouts` nos testes: reproduz a
 * semântica que o código usa (chave única org+contato, `skipDuplicates`,
 * `updateMany` condicional por data) para testar corrida entre gravação e
 * reversão sem Postgres.
 */
export type OptOutRow = {
  id: string;
  organizationId: string;
  contactId: string;
  active: boolean;
  optedOutAt: Date;
  source: string;
  channel: string | null;
  originConversationId: string | null;
  actorUserId: string | null;
  aiAgentId: string | null;
  automationId: string | null;
  revokedAt: Date | null;
  revokedSource: string | null;
  revokedByUserId: string | null;
};

type Where = {
  organizationId?: string;
  contactId?: string;
  active?: boolean;
  optedOutAt?: { lt?: Date };
  OR?: Array<{ revokedAt?: null | { lte: Date } }>;
};

export function createOptOutFake() {
  const rows: OptOutRow[] = [];
  const state = { failReads: false, reads: 0 };
  const matches = (r: OptOutRow, w: Where): boolean => {
    if (w.organizationId !== undefined && r.organizationId !== w.organizationId) return false;
    if (w.contactId !== undefined && r.contactId !== w.contactId) return false;
    if (w.active !== undefined && r.active !== w.active) return false;
    if (w.optedOutAt?.lt && !(r.optedOutAt.getTime() < w.optedOutAt.lt.getTime())) return false;
    if (w.OR) {
      const ok = w.OR.some((c) => (c.revokedAt === null ? r.revokedAt === null : !!c.revokedAt && r.revokedAt !== null && r.revokedAt.getTime() <= c.revokedAt.lte.getTime()));
      if (!ok) return false;
    }
    return true;
  };
  const model = {
    findFirst: async (a: { where: Where }) => {
      state.reads++;
      if (state.failReads) throw new Error("db down");
      return rows.find((r) => matches(r, a.where)) ?? null;
    },
    findMany: async (a: { where: Where }) => {
      state.reads++;
      if (state.failReads) throw new Error("db down");
      return rows.filter((r) => matches(r, a.where));
    },
    createMany: async (a: { data: Array<Partial<OptOutRow>>; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const d of a.data) {
        if (rows.some((r) => r.organizationId === d.organizationId && r.contactId === d.contactId)) continue;
        rows.push({ id: `oo-${rows.length + 1}`, revokedAt: null, revokedSource: null, revokedByUserId: null, ...d } as OptOutRow);
        count++;
      }
      return { count };
    },
    updateMany: async (a: { where: Where; data: Partial<OptOutRow> }) => {
      let count = 0;
      for (const r of rows) {
        if (matches(r, a.where)) {
          Object.assign(r, a.data);
          count++;
        }
      }
      return { count };
    },
  };
  return { rows, state, model };
}

type Fake = ReturnType<typeof createOptOutFake>;
const KEY = "__contactOptOutFake";

/** Para `vi.mock("@/lib/prisma-base")`: cria o banco em memória e o registra para o teste. */
export function installOptOutFake(): Fake["model"] {
  const f = createOptOutFake();
  (globalThis as Record<string, unknown>)[KEY] = f;
  return f.model;
}

/** No teste: o banco em memória instalado pelo mock. */
export function getOptOutFake(): Fake {
  return (globalThis as Record<string, unknown>)[KEY] as Fake;
}

/** Limpa o banco em memória (use no beforeEach). */
export function resetOptOutFake(): void {
  const f = getOptOutFake();
  if (!f) return;
  f.rows.length = 0;
  f.state.failReads = false;
  f.state.reads = 0;
}
