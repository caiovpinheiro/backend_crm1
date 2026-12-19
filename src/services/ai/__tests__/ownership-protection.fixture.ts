/**
 * Banco em memória mínimo para provar a proteção da conversa conduzida por IA
 * (`ownership-protection.ts`). Responde só às consultas que o predicado faz, com
 * os mesmos nomes de modelo do Prisma. Dados 100% sintéticos.
 */

export const ORG = "org_sint";
export const CONV = "conv_sint";
export const CONTACT = "ct_sint";
export const AGENT = "ai_sint";
export const PERSON = "pessoa_sint";

type Msg = { conversationId: string; direction: string; authorType: string; isPrivate: boolean; messageType: string; createdAt: Date };
type Turn = { conversationId: string; status: string; createdAt: Date; updatedAt: Date };
type ConvRow = {
  id: string;
  organizationId: string;
  contactId: string;
  status: string;
  assignedToId: string | null;
  lastInboundAt: Date | null;
  assignedTo: { type: string; aiAgentConfig: { active: boolean } | null } | null;
};

export type FakeDb = {
  settings: Record<string, string>;
  conversations: Map<string, ConvRow>;
  states: Map<string, { owner: string; stage: string; humanActive: boolean; collectedVariables?: unknown }>;
  turnLogs: Array<{ conversationId: string; error: string | null; createdAt: Date }>;
  pendings: Array<{ conversationId: string; status: string; triggerSource: string }>;
  messages: Msg[];
  turns: Turn[];
  deals: Map<string, { contactId: string | null }>;
  /** Contagem de consultas por modelo, para provar "chave desligada = nenhuma consulta extra". */
  calls: Record<string, number>;
  failAll: boolean;
};

export const db: FakeDb = {
  settings: {},
  conversations: new Map(),
  states: new Map(),
  turnLogs: [],
  pendings: [],
  messages: [],
  turns: [],
  deals: new Map(),
  calls: {},
  failAll: false,
};

function hit(model: string): void {
  db.calls[model] = (db.calls[model] ?? 0) + 1;
  if (db.failAll) throw new Error("banco indisponível (teste)");
}

const minutes = (n: number) => new Date(Date.now() - n * 60_000);

/** Estado de partida: agente ativo conduzindo (já respondeu), proteção ligada, atendimento por IA ligado. */
export function resetDb(opts: { protection?: "on" | "off" | null } = {}): void {
  db.settings = { "ai.newAttendanceEnabled": "true" };
  if (opts.protection !== null) db.settings["ai.ownershipProtection"] = opts.protection ?? "on";
  db.conversations = new Map();
  db.states = new Map();
  db.turnLogs = [];
  db.pendings = [];
  db.messages = [];
  db.turns = [];
  db.deals = new Map([["deal_sint", { contactId: CONTACT }]]);
  db.calls = {};
  db.failAll = false;
  db.conversations.set(CONV, {
    id: CONV,
    organizationId: ORG,
    contactId: CONTACT,
    status: "OPEN",
    assignedToId: AGENT,
    lastInboundAt: minutes(1),
    assignedTo: { type: "AI", aiAgentConfig: { active: true } },
  });
  db.messages.push({ conversationId: CONV, direction: "out", authorType: "bot", isPrivate: false, messageType: "text", createdAt: minutes(2) });
}

export function setOwner(convId: string, owner: "person" | "agent" | "none"): void {
  const c = db.conversations.get(convId)!;
  if (owner === "person") {
    c.assignedToId = PERSON;
    c.assignedTo = { type: "HUMAN", aiAgentConfig: null };
  } else if (owner === "agent") {
    c.assignedToId = AGENT;
    c.assignedTo = { type: "AI", aiAgentConfig: { active: true } };
  } else {
    c.assignedToId = null;
    c.assignedTo = null;
  }
}

export function addMessage(m: Partial<Msg> & { minutesAgo: number }): void {
  db.messages.push({
    conversationId: CONV,
    direction: "out",
    authorType: "bot",
    isPrivate: false,
    messageType: "text",
    createdAt: minutes(m.minutesAgo),
    ...m,
  } as Msg);
}

export function addTurnLog(error: string | null, minutesAgo: number): void {
  db.turnLogs.push({ conversationId: CONV, error, createdAt: minutes(minutesAgo) });
}

export function addTurn(status: string, minutesAgo: number): void {
  db.turns.push({ conversationId: CONV, status, createdAt: minutes(minutesAgo), updatedAt: minutes(minutesAgo) });
}

type Where = Record<string, unknown>;
const newest = <T extends { createdAt: Date }>(rows: T[]) => [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;

export const fakePrismaBase = {
  organizationSetting: {
    findFirst: async ({ where }: { where: Where }) => {
      hit("organizationSetting");
      const v = db.settings[where.key as string];
      return v === undefined ? null : { value: v };
    },
  },
  conversation: {
    findUnique: async ({ where }: { where: { id: string } }) => {
      hit("conversation");
      return db.conversations.get(where.id) ?? null;
    },
    findMany: async ({ where }: { where: Where }) => {
      hit("conversation");
      return [...db.conversations.values()].filter(
        (c) =>
          c.organizationId === where.organizationId &&
          c.contactId === where.contactId &&
          c.status !== "RESOLVED" &&
          c.assignedTo?.type === "AI",
      );
    },
  },
  aISimpleConversationState: {
    findUnique: async ({ where }: { where: { conversationId: string } }) => {
      hit("aISimpleConversationState");
      return db.states.get(where.conversationId) ?? null;
    },
  },
  distributionPending: {
    findFirst: async ({ where }: { where: Where }) => {
      hit("distributionPending");
      const sources = (where.triggerSource as { in: string[] }).in;
      return db.pendings.find((p) => p.conversationId === where.conversationId && p.status === where.status && sources.includes(p.triggerSource)) ?? null;
    },
  },
  message: {
    findFirst: async ({ where }: { where: Where }) => {
      hit("message");
      let rows = db.messages.filter((m) => m.conversationId === where.conversationId && m.direction === "out" && !m.isPrivate);
      if (where.authorType) rows = rows.filter((m) => m.authorType === where.authorType);
      else rows = rows.filter((m) => m.messageType !== "note");
      return newest(rows);
    },
  },
  conversationTurn: {
    findFirst: async ({ where }: { where: Where }) => {
      hit("conversationTurn");
      let rows = db.turns.filter((t) => t.conversationId === where.conversationId);
      const st = where.status as { in: string[] } | undefined;
      if (st) {
        const since = (where.updatedAt as { gt: Date }).gt;
        rows = rows.filter((t) => st.in.includes(t.status) && t.updatedAt > since);
      }
      return newest(rows);
    },
  },
  aISimpleTurnLog: {
    findFirst: async ({ where }: { where: Where }) => {
      hit("aISimpleTurnLog");
      return newest(db.turnLogs.filter((t) => t.conversationId === where.conversationId));
    },
  },
  deal: {
    findUnique: async ({ where }: { where: { id: string } }) => {
      hit("deal");
      return db.deals.get(where.id) ?? null;
    },
  },
};
