/**
 * POST /api/integrations/inscricao/notify-managers
 *
 * - Só Bearer; permissão `conversation:send_template`.
 * - Destinatários: `userIds` ou, por padrão, ADMIN/MANAGER da org do token.
 * - Telefone sempre mascarado na resposta.
 * - `dryRun` monta e valida sem chamar a Meta.
 */
import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  auth: vi.fn(),
  perm: vi.fn(),
  channelFindFirst: vi.fn(),
  userFindMany: vi.fn(),
  send: vi.fn(),
  clientFromConfig: vi.fn(),
  configured: true,
}));

// `withApiAuthContext` como na produção: Bearer válido → ator INTEGRATION; sessão → HUMAN.
// `withIntegrationsApi` (real) decide a partir do ator.
vi.mock("@/lib/api-auth", async () => {
  const { runWithContext } = await import("@/lib/request-context");
  return {
    withApiAuthContext: async (request: Request, handler: (u: unknown) => unknown) => {
      const r = await h.auth(request);
      if (!r.ok) return r.response;
      const actor = r.viaToken ? { type: "INTEGRATION", label: "API Token" } : { type: "HUMAN", label: r.user.name };
      const user = { ...r.user, actor };
      return runWithContext(
        { organizationId: user.organizationId, userId: user.id, isSuperAdmin: false, actor } as never,
        () => handler(user),
      );
    },
  };
});
vi.mock("@/lib/authz/resource-policy", () => ({ requirePermissionForUser: h.perm }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    channel: { findFirst: h.channelFindFirst },
    user: { findMany: h.userFindMany },
  },
}));
vi.mock("@/lib/meta-whatsapp/client", () => ({
  metaClientFromConfig: h.clientFromConfig,
  isMetaGraphError: (e: unknown) => Boolean(e && (e as { isMeta?: boolean }).isMeta),
  formatMetaSendError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { POST } from "./route";

const TOKEN_USER = {
  id: "u_tech",
  name: "Inscrição",
  email: "tech@example.test",
  role: "ADMIN",
  organizationId: "org_1",
  isSuperAdmin: false,
};

const CHANNEL = { id: "ch_1", name: "WhatsApp Oficial", status: "CONNECTED", config: { accessToken: "x" } };

// Telefones fictícios (faixa de teste), nunca números reais.
const USERS = [
  { id: "u_admin", name: "Ana", role: "ADMIN", phone: "(11) 90000-0001" },
  { id: "u_mgr", name: "Bruno", role: "MANAGER", phone: "+55 21 90000-0002" },
  { id: "u_nophone", name: "Carla", role: "MANAGER", phone: null },
];

function bearerOk() {
  h.auth.mockResolvedValue({ ok: true, user: TOKEN_USER, viaToken: true, tokenHash: "hash" });
}

const BASE_BODY = {
  templateName: "alerta_inscricao_falhou",
  languageCode: "pt_BR",
  variables: ["Inscrição automática", "5 falhas seguidas"],
};

function call(body: unknown, headers: Record<string, string> = { authorization: "Bearer eduit_x" }) {
  return POST(
    new Request("http://localhost/api/integrations/inscricao/notify-managers", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  h.auth.mockReset();
  h.perm.mockReset().mockResolvedValue(null);
  h.channelFindFirst.mockReset().mockResolvedValue(CHANNEL);
  h.userFindMany.mockReset().mockResolvedValue(USERS);
  h.send.mockReset().mockImplementation(async (to: string) => ({ messages: [{ id: `wamid.${to.slice(-4)}` }] }));
  h.configured = true;
  h.clientFromConfig.mockReset().mockImplementation(() => ({
    get configured() {
      return h.configured;
    },
    sendTemplate: h.send,
  }));
});

describe("auth", () => {
  it("sem token: 401 e nada é consultado", async () => {
    h.auth.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ message: "Não autorizado." }, { status: 401 }),
    });
    const res = await call(BASE_BODY, {});
    expect(res.status).toBe(401);
    expect(h.channelFindFirst).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it("sessão sem Bearer: 401 bearer_required", async () => {
    h.auth.mockResolvedValue({ ok: true, user: TOKEN_USER, viaToken: false });
    const res = await call(BASE_BODY, {});
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "bearer_required" });
    expect(h.perm).not.toHaveBeenCalled();
  });

  it("token sem conversation:send_template: 403", async () => {
    bearerOk();
    h.perm.mockResolvedValue(
      NextResponse.json(
        { message: "Acesso negado.", required: "conversation:send_template" },
        { status: 403 },
      ),
    );
    const res = await call(BASE_BODY);
    expect(res.status).toBe(403);
    expect(h.perm).toHaveBeenCalledWith(
      expect.objectContaining({ id: TOKEN_USER.id, actor: expect.objectContaining({ type: "INTEGRATION" }) }),
      "conversation:send_template",
    );
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("corpo", () => {
  it.each([
    [{ ...BASE_BODY, templateName: "Alerta Inscrição" }, /templateName/],
    [{ ...BASE_BODY, languageCode: "portuguese" }, /languageCode/],
    [{ ...BASE_BODY, variables: "x" }, /variables/],
    [{ ...BASE_BODY, variables: [1] }, /strings/],
    [{ ...BASE_BODY, roles: ["MEMBER"] }, /roles/],
    [{ ...BASE_BODY, dryRun: "sim" }, /dryRun/],
    [{ ...BASE_BODY, userIds: [""] }, /userId/],
  ])("400 para %j", async (body, msg) => {
    bearerOk();
    const res = await call(body);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(msg);
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("dryRun", () => {
  it("monta components e destinatários, não chama a Meta", async () => {
    bearerOk();
    const res = await call({ ...BASE_BODY, dryRun: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(h.send).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      ok: true,
      dryRun: true,
      channel: { id: "ch_1", name: "WhatsApp Oficial" },
      template: {
        name: "alerta_inscricao_falhou",
        languageCode: "pt_BR",
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "Inscrição automática" },
              { type: "text", text: "5 falhas seguidas" },
            ],
          },
        ],
      },
      summary: { total: 3, sent: 0, ready: 2, failed: 0, skipped: 1, truncated: false },
    });
    expect(body.results).toEqual([
      { userId: "u_admin", name: "Ana", role: "ADMIN", phone: "***0001", status: "ready" },
      { userId: "u_mgr", name: "Bruno", role: "MANAGER", phone: "***0002", status: "ready" },
      {
        userId: "u_nophone",
        name: "Carla",
        role: "MANAGER",
        phone: "",
        status: "skipped",
        error: { code: "NO_PHONE", message: "Usuário sem telefone cadastrado." },
      },
    ]);
    // Nenhum telefone completo sai na resposta.
    expect(JSON.stringify(body)).not.toMatch(/900000001|900000002/);
  });

  it("usa credenciais do canal da org, nunca o fallback de env", async () => {
    bearerOk();
    await call({ ...BASE_BODY, dryRun: true });
    expect(h.clientFromConfig).toHaveBeenCalledWith(CHANNEL.config, { allowEnvFallback: false });
    expect(h.channelFindFirst.mock.calls[0][0]).toMatchObject({
      where: { organizationId: "org_1", type: "WHATSAPP", provider: "META_CLOUD_API", status: "CONNECTED" },
      orderBy: { createdAt: "asc" },
    });
  });

  it("normaliza quebra de linha/tab das variáveis (a Meta recusa)", async () => {
    bearerOk();
    const body = await (
      await call({ ...BASE_BODY, variables: ["linha 1\r\nlinha 2\tfim      ok"], dryRun: true })
    ).json();
    expect(body.template.components[0].parameters[0].text).toBe("linha 1 linha 2 fim   ok");
  });
});

describe("destinatários", () => {
  it("padrão: ADMIN e MANAGER humanos da org do token", async () => {
    bearerOk();
    await call({ ...BASE_BODY, dryRun: true });
    expect(h.userFindMany.mock.calls[0][0].where).toEqual({
      organizationId: "org_1",
      type: "HUMAN",
      isErased: false,
      role: { in: ["ADMIN", "MANAGER"] },
    });
  });

  it("roles restringe o padrão", async () => {
    bearerOk();
    await call({ ...BASE_BODY, roles: ["ADMIN"], dryRun: true });
    expect(h.userFindMany.mock.calls[0][0].where.role).toEqual({ in: ["ADMIN"] });
  });

  it("userIds tem precedência; id fora da org vira USER_NOT_FOUND", async () => {
    bearerOk();
    h.userFindMany.mockResolvedValue([USERS[0]]);
    const body = await (
      await call({ ...BASE_BODY, userIds: ["u_admin", "u_outra_org"], roles: ["MANAGER"], dryRun: true })
    ).json();
    const where = h.userFindMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ organizationId: "org_1", id: { in: ["u_admin", "u_outra_org"] } });
    expect(where.role).toBeUndefined();
    expect(body.results.map((r: { userId: string; status: string }) => [r.userId, r.status])).toEqual([
      ["u_admin", "ready"],
      ["u_outra_org", "skipped"],
    ]);
    expect(body.results[1].error.code).toBe("USER_NOT_FOUND");
  });

  it("mesmo telefone em dois usuários recebe uma vez", async () => {
    bearerOk();
    h.userFindMany.mockResolvedValue([
      USERS[0],
      { id: "u_dup", name: "Dup", role: "MANAGER", phone: "11900000001" },
    ]);
    const body = await (await call(BASE_BODY)).json();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(body.results[1]).toMatchObject({ status: "skipped", error: { code: "DUPLICATE_PHONE" } });
  });
});

describe("envio", () => {
  it("envia o template a cada telefone e devolve enviados/falhas por usuário", async () => {
    bearerOk();
    h.send.mockImplementation(async (to: string) => {
      if (to.endsWith("0002")) {
        throw Object.assign(new Error("Template não existe na WABA para 5521900000002 (code 132001)"), {
          isMeta: true,
          code: 132001,
        });
      }
      return { messages: [{ id: "wamid.ok" }] };
    });
    const res = await call(BASE_BODY);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledWith(
      "5511900000001",
      "alerta_inscricao_falhou",
      "pt_BR",
      body.template.components,
      undefined,
      { maxAttempts: 1, timeoutMs: 10_000 },
    );
    expect(body.ok).toBe(false);
    expect(body.summary).toMatchObject({ total: 3, sent: 1, failed: 1, skipped: 1 });
    expect(body.results[0]).toMatchObject({ userId: "u_admin", status: "sent", messageId: "wamid.ok" });
    expect(body.results[1]).toMatchObject({
      userId: "u_mgr",
      phone: "***0002",
      status: "failed",
      error: { code: "META_132001" },
    });
    // Número citado no erro da Meta é ocultado.
    expect(body.results[1].error.message).not.toMatch(/5521900000002/);
  });

  it("todos enviados: ok true", async () => {
    bearerOk();
    const body = await (await call(BASE_BODY)).json();
    expect(body.ok).toBe(true);
    expect(body.summary).toMatchObject({ sent: 2, failed: 0 });
  });

  it("org sem WhatsApp Cloud API conectado: 409 NO_META_CHANNEL", async () => {
    bearerOk();
    h.channelFindFirst.mockResolvedValue(null);
    const res = await call({ ...BASE_BODY, dryRun: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "NO_META_CHANNEL" });
    expect(h.userFindMany).not.toHaveBeenCalled();
  });

  it("channelId de outra org: 404 CHANNEL_NOT_FOUND", async () => {
    bearerOk();
    h.channelFindFirst.mockResolvedValue(null);
    const res = await call({ ...BASE_BODY, channelId: "ch_outra" });
    expect(res.status).toBe(404);
    expect(h.channelFindFirst.mock.calls[0][0].where).toMatchObject({ organizationId: "org_1", id: "ch_outra" });
  });

  it("canal sem credenciais: 409 CHANNEL_NOT_CONFIGURED", async () => {
    bearerOk();
    h.configured = false;
    const res = await call(BASE_BODY);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CHANNEL_NOT_CONFIGURED" });
    expect(h.send).not.toHaveBeenCalled();
  });
});
