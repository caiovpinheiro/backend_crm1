/**
 * Kill switch de envio proativo (E0.1) no envio por API externa (F3):
 * token Bearer com envios parados recebe 423 com código, sem tocar no
 * envio; sessão humana e nota não são afetadas; o handler do token roda
 * dentro do escopo proativo "api_external".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  killSwitch: null as string | null,
  viaToken: true,
  dealFindUnique: vi.fn(async (): Promise<unknown> => null),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { organizationSetting: { findFirst: vi.fn(async () => (h.killSwitch === null ? null : { value: h.killSwitch })) } },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { deal: { findUnique: h.dealFindUnique } } }));
vi.mock("@/lib/rate-limit", () => ({ withRateLimit: vi.fn(async () => ({ ok: true })), consumeRateLimit: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/services/api-tokens", () => ({ validateToken: vi.fn(async () => null) }));
vi.mock("@/lib/api-auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api-auth")>();
  return {
    ...real,
    authenticateApiRequest: vi.fn(async () => ({
      ok: true,
      viaToken: h.viaToken,
      user: {
        id: "u-1",
        name: "n8n",
        email: "n8n@x",
        role: "ADMIN",
        organizationId: "org-1",
        isSuperAdmin: false,
        actor: h.viaToken ? { type: "INTEGRATION", label: "n8n" } : { type: "HUMAN", label: "Ana" },
      },
    })),
  };
});
vi.mock("@/services/outbound-messaging", () => ({
  createInternalNoteOnConversation: vi.fn(),
  sendInteractiveButtonsToConversation: vi.fn(),
  sendInteractiveListToConversation: vi.fn(),
  sendTemplateToConversation: vi.fn(),
  sendTextToConversation: vi.fn(),
}));

import { POST } from "./route";
import { currentProactiveSendScope } from "@/lib/proactive-send-guard";
import { runWithApiUserContext } from "@/lib/api-auth";

const req = (body: Record<string, unknown>) =>
  new Request("http://x/api/deals/d-1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer eduit_x" },
    body: JSON.stringify(body),
  });
const ctx = { params: Promise.resolve({ id: "d-1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  h.killSwitch = null;
  h.viaToken = true;
  h.dealFindUnique.mockResolvedValue(null);
});

describe("POST /api/deals/:id/messages — kill switch de envio proativo", () => {
  it("token Bearer, acionado: 423 PROACTIVE_SENDS_STOPPED, sem tocar no negócio nem no envio", async () => {
    h.killSwitch = "true";
    const res = await POST(req({ kind: "text", content: "Oi" }), ctx);
    expect(res.status).toBe(423);
    expect(await res.json()).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED" });
    expect(h.dealFindUnique).not.toHaveBeenCalled();
    // A org lida é a do TOKEN autenticado, nunca um parâmetro da requisição.
    const { prismaBase } = await import("@/lib/prisma-base");
    expect((prismaBase.organizationSetting.findFirst as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({
      where: { organizationId: "org-1", key: "proactive.sendsStopped" },
    });
  });

  it("organizationId no corpo da requisição é ignorado pela guarda", async () => {
    h.killSwitch = "true";
    const res = await POST(req({ kind: "text", content: "Oi", organizationId: "org-outra" }), ctx);
    expect(res.status).toBe(423);
    const { prismaBase } = await import("@/lib/prisma-base");
    const orgs = (prismaBase.organizationSetting.findFirst as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[0] as { where: { organizationId: string } }).where.organizationId);
    expect(orgs).not.toContain("org-outra");
  });

  it("token Bearer, liberado: segue (aqui 404 do negócio simulado)", async () => {
    const res = await POST(req({ kind: "template", templateName: "x" }), ctx);
    expect(res.status).toBe(404);
  });

  it("nota não é envio: segue mesmo acionado", async () => {
    h.killSwitch = "true";
    const res = await POST(req({ kind: "note", content: "anotação" }), ctx);
    expect(res.status).toBe(404);
  });

  it("sessão humana não é API externa: segue mesmo acionado", async () => {
    h.killSwitch = "true";
    h.viaToken = false;
    const res = await POST(req({ kind: "text", content: "Oi" }), ctx);
    expect(res.status).toBe(404);
  });
});

describe("runWithApiUserContext — escopo da API externa", () => {
  const user = (type: "INTEGRATION" | "HUMAN") => ({
    id: "u-1", name: "n", email: "e", role: "ADMIN", organizationId: "org-1", isSuperAdmin: false,
    actor: { type, label: "x" },
  });

  it("token (ator INTEGRATION) roda no escopo \"api_external\"; sessão humana, sem escopo", async () => {
    expect(await runWithApiUserContext(user("INTEGRATION"), async () => currentProactiveSendScope())).toEqual({ origin: "api_external", organizationId: "org-1" });
    expect(await runWithApiUserContext(user("HUMAN"), async () => currentProactiveSendScope())).toBeUndefined();
  });
});
