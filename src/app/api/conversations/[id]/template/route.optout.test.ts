/**
 * N6: a rota humana de modelo devolve o código do bloqueio por contato que o serviço apurou
 * (409 CONTACT_OPTED_OUT, 423 PROACTIVE_SENDS_STOPPED), não um erro genérico.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: async (handler: (s: unknown) => unknown) =>
    handler({ user: { id: "u1", name: "Ana", email: "a@x", role: "MEMBER", organizationId: "o1", isSuperAdmin: false } }),
}));
vi.mock("@/lib/conversation-access", () => ({ requireConversationAccess: async () => null }));
vi.mock("@/services/outbound-messaging", () => ({ sendTemplateToConversation: m.send }));
vi.mock("../messages/route", () => ({}));

import { POST } from "./route";

const ctx = { params: Promise.resolve({ id: "c1" }) };
const req = () => new Request("http://x", { method: "POST", body: JSON.stringify({ templateName: "t" }) });

beforeEach(() => m.send.mockReset());

describe("POST /api/conversations/:id/template: bloqueio por contato", () => {
  it("409 com code CONTACT_OPTED_OUT", async () => {
    m.send.mockResolvedValue({ ok: false, status: 409, message: "O contato pediu para não receber mensagens proativas.", code: "CONTACT_OPTED_OUT" });
    const res = await POST(req(), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONTACT_OPTED_OUT" });
  });
  it("423 com code PROACTIVE_SENDS_STOPPED", async () => {
    m.send.mockResolvedValue({ ok: false, status: 423, message: "parado", code: "PROACTIVE_SENDS_STOPPED" });
    const res = await POST(req(), ctx);
    expect(res.status).toBe(423);
    expect(await res.json()).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED" });
  });
  it("falha sem código: segue só com a mensagem", async () => {
    m.send.mockResolvedValue({ ok: false, status: 404, message: "Conversa não encontrada." });
    const res = await POST(req(), ctx);
    expect(await res.json()).toEqual({ message: "Conversa não encontrada." });
  });
});
