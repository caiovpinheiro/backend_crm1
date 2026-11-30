import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  validate: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: async () => ({ ok: true, user: { id: "u1" } }),
  runWithApiUserContext: async (_u: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/authz/resource-policy", () => ({ requirePermissionForUser: async () => null }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    productMessageTemplate: {
      findMany: mocks.findMany,
      findFirst: mocks.findFirst,
      findUnique: mocks.findUnique,
      create: mocks.create,
      update: mocks.update,
    },
  },
}));
vi.mock("@/services/product-message-buttons", async (orig) => {
  const actual = await orig<typeof import("@/services/product-message-buttons")>();
  return { ...actual, validateButtonsInput: mocks.validate };
});

import { GET, POST } from "../route";
import { PATCH } from "../[id]/route";

const json = (method: string, body: unknown) =>
  new Request("http://x", { method, body: JSON.stringify(body) });
const ctx = { params: Promise.resolve({ id: "t1" }) };
const BTN = { id: "b1", label: "Falar", kind: "custom", actions: [{ type: "add_note", text: "x" }] };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findFirst.mockResolvedValue(null);
  mocks.create.mockImplementation(async ({ data }) => ({ id: "t1", ...data }));
  mocks.update.mockImplementation(async ({ data }) => ({ id: "t1", kind: "COURSE", ...data }));
  mocks.findUnique.mockResolvedValue({ id: "t1", kind: "COURSE", courseLevel: null });
});

describe("product-messages API com botões", () => {
  it("POST COURSE sem buttons grava o botão de grade padrão", async () => {
    const res = await POST(json("POST", { name: "n", content: "c", kind: "COURSE" }));
    expect(res.status).toBe(201);
    const data = mocks.create.mock.calls[0][0].data;
    expect(data.buttons).toHaveLength(1);
    expect(data.buttons[0]).toMatchObject({ kind: "grade", label: "Ver grade curricular" });
    expect((await res.json()).template.buttons).toHaveLength(1);
  });

  it("POST SERVICE sem buttons grava []", async () => {
    const res = await POST(json("POST", { name: "n", content: "c", kind: "SERVICE" }));
    expect(res.status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data.buttons).toEqual([]);
  });

  it("POST com buttons válidos grava o resultado do validador", async () => {
    mocks.validate.mockResolvedValue({ ok: true, buttons: [BTN] });
    await POST(json("POST", { name: "n", content: "c", kind: "SERVICE", buttons: [BTN] }));
    expect(mocks.create.mock.calls[0][0].data.buttons).toEqual([BTN]);
  });

  it("POST com buttons inválidos: 400 com a mensagem do validador", async () => {
    mocks.validate.mockResolvedValue({ ok: false, message: "Máximo de 3 botões." });
    const res = await POST(json("POST", { name: "n", content: "c", kind: "SERVICE", buttons: [1] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: "Máximo de 3 botões." });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("PATCH com buttons inválidos: 400", async () => {
    mocks.validate.mockResolvedValue({ ok: false, message: "Botão 1 inválido." });
    const res = await PATCH(json("PATCH", { buttons: [1] }), ctx);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: "Botão 1 inválido." });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("PATCH com buttons válidos grava; sem a chave não mexe na coluna", async () => {
    mocks.validate.mockResolvedValue({ ok: true, buttons: [BTN] });
    await PATCH(json("PATCH", { buttons: [BTN] }), ctx);
    expect(mocks.update.mock.calls[0][0].data.buttons).toEqual([BTN]);

    mocks.update.mockClear();
    const res = await PATCH(json("PATCH", { name: "novo" }), ctx);
    expect(res.status).toBe(200);
    expect("buttons" in mocks.update.mock.calls[0][0].data).toBe(false);
  });

  it("GET devolve buttons parseados", async () => {
    mocks.findMany.mockResolvedValue([{ id: "t1", buttons: [BTN, { junk: true }] }, { id: "t2", buttons: null }]);
    const body = await (await GET(new Request("http://x"))).json();
    expect(body.templates[0].buttons).toEqual([BTN]);
    expect(body.templates[1].buttons).toEqual([]);
  });
});
