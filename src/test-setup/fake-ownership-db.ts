/**
 * Banco em memória mínimo para testar troca de dono (conversa, contato,
 * negócio) sem Postgres. Só o que `ownership-apply` e as funções de dono de
 * `deals.ts` usam. Filtros: igualdade, null, not, in, OR/AND e o tipo do
 * usuário dono por relação (`assignedTo` / `owner`).
 */

export type FakeUser = { id: string; name: string; type: "HUMAN" | "AI"; organizationId: string; isErased?: boolean };
export type FakeConversation = {
  id: string;
  contactId: string | null;
  externalId: string | null;
  assignedToId: string | null;
  departmentId: string | null;
  status?: string;
  routeMode?: string | null;
  aiGreetedAt?: Date | null;
  assignedVia?: string | null;
};
export type FakeContact = { id: string; name: string; assignedToId: string | null };
export type FakeDeal = { id: string; contactId: string | null; status: "OPEN" | "WON" | "LOST"; ownerId: string | null; pipelineId: string | null; assignedVia?: string | null };

export type FakeState = {
  users: FakeUser[];
  conversations: FakeConversation[];
  contacts: FakeContact[];
  deals: FakeDeal[];
  dealEvents: Array<Record<string, unknown>>;
  activityEvents: Array<Record<string, unknown>>;
  /** Chamado antes de cada UPDATE da conversa: permite simular uma pessoa assumindo no meio do caminho. */
  beforeConversationWrite?: () => void;
};

export function freshState(): FakeState {
  return {
    // `isErased` tem default false no schema; o seed dos testes não precisa repeti-lo.
    get users() { return this._users; },
    set users(list: FakeUser[]) { this._users = list.map((u) => ({ isErased: false, ...u })); },
    _users: [] as FakeUser[],
    conversations: [], contacts: [], deals: [], dealEvents: [], activityEvents: [],
  } as FakeState & { _users: FakeUser[] };
}

type Where = Record<string, unknown> | undefined;

function relationOf(state: FakeState, row: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const idKey = key === "assignedTo" ? "assignedToId" : key === "owner" ? "ownerId" : null;
  if (!idKey) return null;
  const id = row[idKey] as string | null;
  const u = id ? state.users.find((x) => x.id === id) : null;
  return u ? { ...u } : null;
}

function matchValue(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond && typeof cond === "object" && !(cond instanceof Date)) {
    const c = cond as Record<string, unknown>;
    if ("not" in c) return !matchValue(value, c.not);
    if ("in" in c) return (c.in as unknown[]).includes(value);
    if ("equals" in c) return matchValue(value, c.equals);
    throw new Error(`filtro não suportado: ${JSON.stringify(cond)}`);
  }
  return value === cond;
}

export function matches(state: FakeState, row: Record<string, unknown>, where: Where): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return (cond as Where[]).some((w) => matches(state, row, w));
    if (key === "AND") return (cond as Where[]).every((w) => matches(state, row, w));
    if (key === "NOT") return !matches(state, row, cond as Where);
    if (key === "assignedTo" || key === "owner") {
      const rel = relationOf(state, row, key);
      if (cond === null) return rel === null;
      if (!rel) return false;
      return matches(state, rel, cond as Where);
    }
    return matchValue(row[key], cond);
  });
}

/** Banco falso no formato do `prisma`/`tx` do projeto. */
export function makeFakePrisma(state: FakeState, extra: Record<string, () => Array<Record<string, unknown>>> = {}) {
  const withRelations = (kind: "conversation" | "contact" | "deal", row: Record<string, unknown>) => {
    const out: Record<string, unknown> = { ...row };
    if (kind === "conversation" || kind === "contact") out.assignedTo = relationOf(state, row, "assignedTo");
    if (kind === "deal") {
      out.owner = relationOf(state, row, "owner");
      out.stage = { pipelineId: row.pipelineId ?? null };
    }
    return out;
  };

  const table = <T extends { id: string }>(rows: () => T[], kind: "conversation" | "contact" | "deal", opts: { beforeWrite?: () => void } = {}) => ({
    findUnique: async (a: { where: { id: string } }) => {
      const r = rows().find((x) => x.id === a.where.id);
      return r ? withRelations(kind, r as unknown as Record<string, unknown>) : null;
    },
    findFirst: async (a: { where?: Where }) => {
      const r = rows().find((x) => matches(state, x as unknown as Record<string, unknown>, a.where));
      return r ? withRelations(kind, r as unknown as Record<string, unknown>) : null;
    },
    findMany: async (a: { where?: Where; take?: number }) =>
      rows()
        .filter((x) => matches(state, x as unknown as Record<string, unknown>, a.where))
        .slice(0, a.take ?? 1000)
        .map((r) => withRelations(kind, r as unknown as Record<string, unknown>)),
    update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
      opts.beforeWrite?.();
      const r = rows().find((x) => x.id === a.where.id);
      if (!r) throw new Error(`${kind} ${a.where.id} não existe`);
      Object.assign(r, a.data);
      return { id: r.id };
    },
    updateMany: async (a: { where?: Where; data: Record<string, unknown> }) => {
      opts.beforeWrite?.();
      const hit = rows().filter((x) => matches(state, x as unknown as Record<string, unknown>, a.where));
      for (const r of hit) Object.assign(r, a.data);
      return { count: hit.length };
    },
  });

  // Tabelas simples (departamento, agente, regra): leitura por filtro e update por id.
  const simpleTables = Object.fromEntries(
    Object.entries(extra).map(([name, rows]) => [
      name,
      {
        findUnique: async (a: { where: { id: string } }) => rows().find((r) => r.id === a.where.id) ?? null,
        findFirst: async (a: { where?: Where }) => rows().find((r) => matches(state, r, a.where)) ?? null,
        findMany: async (a: { where?: Where } = {}) => rows().filter((r) => matches(state, r, a.where)),
        update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
          const r = rows().find((x) => x.id === a.where.id);
          if (r) Object.assign(r, a.data);
          return r ?? null;
        },
      },
    ]),
  );

  const db = {
    ...simpleTables,
    user: {
      findUnique: async (a: { where: { id: string } }) => state.users.find((u) => u.id === a.where.id) ?? null,
      findFirst: async (a: { where?: Where }) => state.users.find((u) => matches(state, u as unknown as Record<string, unknown>, a.where)) ?? null,
    },
    conversation: table(() => state.conversations, "conversation", { beforeWrite: () => state.beforeConversationWrite?.() }),
    contact: table(() => state.contacts, "contact"),
    deal: table(() => state.deals, "deal"),
    dealEvent: { create: async (a: { data: Record<string, unknown> }) => { state.dealEvents.push(a.data); return { id: "de" }; } },
    activityEvent: { create: async (a: { data: Record<string, unknown> }) => { state.activityEvents.push(a.data); return { id: "ae" }; } },
    $executeRaw: async () => 0,
  };
  return {
    ...db,
    $transaction: async <T,>(fn: (tx: typeof db) => Promise<T>): Promise<T> => {
      // Transação de verdade no essencial: falhou no meio, nada fica gravado.
      const snapshot = structuredClone({ ...state, beforeConversationWrite: undefined });
      try {
        return await fn(db);
      } catch (e) {
        state.users = snapshot.users;
        state.conversations = snapshot.conversations;
        state.contacts = snapshot.contacts;
        state.deals = snapshot.deals;
        state.dealEvents = snapshot.dealEvents;
        state.activityEvents = snapshot.activityEvents;
        throw e;
      }
    },
  };
}
