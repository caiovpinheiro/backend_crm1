import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tarefa deixada pelo agente (ação `create_activity`) e pela agenda (saída
 * "tarefa para a equipe"). Aqui roda o `createActivity` de verdade — o mock
 * dele escondia que o título e o responsável não eram passados. Só o Prisma
 * é simulado.
 */

const mocks = vi.hoisted(() => ({
  activityCreate: vi.fn(async (args: { data: Record<string, unknown> }) => ({ id: "act-1", ...args.data })),
  departmentFindFirst: vi.fn(async (_a: unknown): Promise<{ id: string } | null> => ({ id: "dep-1" })),
  dealFindFirst: vi.fn(async (_a: unknown): Promise<{ ownerId: string | null } | null> => ({ ownerId: "owner-1" })),
  userFindFirst: vi.fn(async (_a: unknown): Promise<{ id: string } | null> => ({ id: "user-dest" })),
  contactFindFirst: vi.fn(async (_a: unknown): Promise<{ id: string } | null> => ({ id: "ct-1" })),
  activityFindFirst: vi.fn(async (_a: unknown): Promise<{ id: string; description?: string } | null> => null),
  update: vi.fn(async (_id: string, _data: unknown) => undefined),
  lockKeys: [] as string[],
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    activity: { create: mocks.activityCreate, findFirst: mocks.activityFindFirst },
    department: { findFirst: mocks.departmentFindFirst },
    deal: { findFirst: mocks.dealFindFirst },
    user: { findFirst: mocks.userFindFirst },
    contact: { findFirst: mocks.contactFindFirst },
  },
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ $queryRawUnsafe: async (_sql: string, key: string) => { mocks.lockKeys.push(key); return [{}]; } }),
  },
}));

vi.mock("@/services/activities", async (orig) => ({ ...(await orig<object>()), updateActivity: mocks.update }));

import { runWithContext } from "@/lib/request-context";
import { AGENT_TASK_DEFAULT_TITLE, AGENT_TASK_TITLE_MAX, agentTaskTitle, createAgentTask } from "../agent-task";

const inOrg = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "system", isSuperAdmin: false } as never, fn) as Promise<T>;

const created = () => mocks.activityCreate.mock.calls.at(-1)![0].data;

const base = { contactId: "ct-1", dealId: "deal-1", agentUserId: "ai-1", content: "Ligar para o cliente amanhã\nEle pediu retorno às 10h." };

describe("agentTaskTitle", () => {
  it("primeira linha não vazia, cortada no limite", () => {
    expect(agentTaskTitle("\n  Retornar contato  \nresto")).toBe("Retornar contato");
    const long = "a".repeat(AGENT_TASK_TITLE_MAX + 30);
    const t = agentTaskTitle(long);
    expect(t.length).toBe(AGENT_TASK_TITLE_MAX);
    expect(t.endsWith("…")).toBe(true);
  });
  it("sem texto: título padrão", () => {
    expect(agentTaskTitle("   \n ")).toBe(AGENT_TASK_DEFAULT_TITLE);
  });
});

describe("createAgentTask", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.departmentFindFirst.mockResolvedValue({ id: "dep-1" });
    mocks.dealFindFirst.mockResolvedValue({ ownerId: "owner-1" });
    mocks.userFindFirst.mockResolvedValue({ id: "user-dest" });
    mocks.contactFindFirst.mockResolvedValue({ id: "ct-1" });
    mocks.activityFindFirst.mockResolvedValue(null);
    mocks.lockKeys.length = 0;
  });

  it("tarefa aberta igual (mesmo agente, contato e título): devolve a existente, não cria outra", async () => {
    mocks.activityFindFirst.mockResolvedValueOnce({ id: "act-aberta" });
    const r = await inOrg(() => createAgentTask(base));
    expect(r).toEqual({ id: "act-aberta", deduped: true });
    expect(mocks.activityCreate).not.toHaveBeenCalled();
    expect(mocks.activityFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { contactId: "ct-1", createdById: "ai-1", title: "Ligar para o cliente amanhã", completed: false },
    }));
    // A checagem roda sob a trava da chave org+contato+agente.
    expect(mocks.lockKeys).toEqual(["agent-task:org-1:ct-1:ai-1"]);
  });

  it("D4 tarefa reaproveitada recebe o motivo novo, uma vez", async () => {
    mocks.activityFindFirst.mockResolvedValue({ id: "act-aberta", description: "motivo antigo" });
    await inOrg(() => createAgentTask({ ...base, title: "Título fixo", content: "motivo novo", appendIfOpen: true }));
    expect(mocks.update).toHaveBeenCalledWith("act-aberta", { description: "motivo antigo\n\nmotivo novo" });
    mocks.update.mockClear();
    mocks.activityFindFirst.mockResolvedValue({ id: "act-aberta", description: "motivo antigo\n\nmotivo novo" });
    await inOrg(() => createAgentTask({ ...base, title: "Título fixo", content: "motivo novo", appendIfOpen: true }));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.activityCreate).not.toHaveBeenCalled();
  });

  it("contato ou negócio fora da org da sessão: não cria (nada de vínculo cruzado)", async () => {
    mocks.contactFindFirst.mockResolvedValueOnce(null);
    await expect(inOrg(() => createAgentTask(base))).rejects.toThrow("CONTACT_NOT_IN_ORG");
    mocks.dealFindFirst.mockResolvedValueOnce(null);
    await expect(inOrg(() => createAgentTask(base))).rejects.toThrow("DEAL_NOT_IN_ORG");
    expect(mocks.activityCreate).not.toHaveBeenCalled();
  });

  it("cria com título, descrição, autor e o dono do negócio como responsável (destino sem id)", async () => {
    const r = await inOrg(() => createAgentTask({ ...base, destination: { type: "department" }, type: "CALL" }));
    expect(r.id).toBe("act-1");
    expect(created()).toMatchObject({
      organizationId: "org-1",
      type: "CALL",
      title: "Ligar para o cliente amanhã",
      description: base.content,
      contactId: "ct-1",
      dealId: "deal-1",
      userId: "owner-1",
      departmentId: null,
      createdById: "ai-1",
    });
  });

  it("destino padrão departamento com id: tarefa do departamento", async () => {
    await inOrg(() => createAgentTask({ ...base, destination: { type: "department", id: "dep-1" } }));
    expect(created()).toMatchObject({ departmentId: "dep-1", userId: null, type: "TASK" });
  });

  it("departamento de outra org ou apagado: cai no dono do negócio, não perde a tarefa", async () => {
    mocks.departmentFindFirst.mockResolvedValue(null);
    await inOrg(() => createAgentTask({ ...base, destination: { type: "department", id: "dep-x" } }));
    expect(mocks.activityCreate).toHaveBeenCalledTimes(1);
    expect(created()).toMatchObject({ departmentId: null, userId: "owner-1" });
  });

  it("destino pessoa da org: ela é a responsável; pessoa fora da org não entra", async () => {
    await inOrg(() => createAgentTask({ ...base, destination: { type: "user", id: "user-dest" } }));
    expect(created()).toMatchObject({ userId: "user-dest" });
    expect(mocks.userFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "user-dest", organizationId: "org-1" } }));

    mocks.userFindFirst.mockResolvedValue(null);
    await inOrg(() => createAgentTask({ ...base, destination: { type: "user", id: "user-outra-org" } }));
    expect(created()).toMatchObject({ userId: "owner-1" });
  });

  it("sem negócio ou negócio sem dono: o usuário do agente", async () => {
    await inOrg(() => createAgentTask({ ...base, dealId: null }));
    expect(created()).toMatchObject({ userId: "ai-1", dealId: null });
    mocks.dealFindFirst.mockResolvedValue({ ownerId: null });
    await inOrg(() => createAgentTask(base));
    expect(created()).toMatchObject({ userId: "ai-1" });
  });

  it("tipo inválido vira o padrão pedido; título explícito é respeitado e cortado", async () => {
    await inOrg(() => createAgentTask({ ...base, type: "QUALQUER", defaultType: "NOTE", title: "  Título explícito " }));
    expect(created()).toMatchObject({ type: "NOTE", title: "Título explícito" });
  });

  it("erro do banco sobe para quem chamou (não é engolido aqui)", async () => {
    mocks.activityCreate.mockRejectedValueOnce(new Error("FK violada"));
    await expect(inOrg(() => createAgentTask(base))).rejects.toThrow("FK violada");
  });
});
