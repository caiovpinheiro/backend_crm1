/**
 * Rotas `/api/integrations/inscricao/regua/*` (régua de comunicação da
 * inscrição automática):
 *   - só Bearer: sem token 401, sessão 401 `bearer_required`, sem permissão 403;
 *   - token de usuário ADMIN passa em todas;
 *   - montagem da automação `tag_added` → `send_whatsapp_template` → `finish`;
 *   - checagem de canal antes de salvar/ligar automação ativa;
 *   - estado idempotente; isolamento por organização;
 *   - modelos da Meta: listagem, criação assistida e clone.
 *
 * Banco: harness de `/api/integrations/__tests__` (FakeDb escopado pela org do
 * RequestContext). `createAutomation`/`updateAutomation` viram dublês que
 * gravam no FakeDb e registram o que receberam (o contrato com o serviço).
 */
import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  createAutomation: vi.fn(),
  updateAutomation: vi.fn(),
  audit: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  clone: vi.fn(),
  clients: new Map<string, FakeMetaClient>(),
}));

type FakeMetaClient = {
  wabaId: string;
  listMessageTemplates: ReturnType<typeof vi.fn>;
  createMessageTemplate: ReturnType<typeof vi.fn>;
};


// O harness não tem `$transaction` nem a tabela `automation_steps`: aqui os passos moram
// DENTRO da linha da automação, então `automationStep.updateMany` grava neles.
vi.mock("@/lib/prisma", async () => {
  const { fakePrisma, world: w } = await import("@/app/api/integrations/__tests__/harness");
  const wrapped: unknown = new Proxy(fakePrisma as Record<string, unknown>, {
    get(target, prop) {
      if (prop === "$transaction") return async (fn: (tx: unknown) => unknown) => fn(wrapped);
      if (prop === "automationStep") {
        return {
          updateMany: async ({ where, data }: { where: { id: string; automationId: string }; data: { config: unknown } }) => {
            const aut = w.db.table("automation").find((r) => r.id === where.automationId);
            const st = (aut?.steps as { id: string; config: unknown }[] | undefined)?.find((x) => x.id === where.id);
            if (st) st.config = data.config;
            return { count: st ? 1 : 0 };
          },
        };
      }
      return target[prop as string];
    },
  });
  return { prisma: wrapped };
});
vi.mock("@/lib/analytics", async () => (await import("@/app/api/integrations/__tests__/harness")).analyticsModule);
vi.mock("@/lib/auth", async () => (await import("@/app/api/integrations/__tests__/harness")).authModule);
vi.mock("@/services/api-tokens", async () => (await import("@/app/api/integrations/__tests__/harness")).apiTokensModule);
vi.mock("@/lib/queue", async () => (await import("@/app/api/integrations/__tests__/harness")).queueModule);
vi.mock("@/lib/api-access-audit", async () => (await import("@/app/api/integrations/__tests__/harness")).auditModule);
vi.mock("@/lib/rate-limit", async () => (await import("@/app/api/integrations/__tests__/harness")).rateLimitModule);
vi.mock("@/lib/authz", async (importOriginal) =>
  (await import("@/app/api/integrations/__tests__/harness")).authzModule(await importOriginal<typeof import("@/lib/authz")>()),
);
vi.mock("@/lib/cache", async (importOriginal) =>
  (await import("@/app/api/integrations/__tests__/harness")).cacheModule(await importOriginal<typeof import("@/lib/cache")>()),
);
vi.mock("@/lib/metrics", () => ({ observeHttpRequest: vi.fn() }));
vi.mock("@/lib/org-rate-limit", () => ({ enforceOrgApiRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/rate-limit-reject-log", () => ({ logRateLimitReject: vi.fn() }));
vi.mock("@/lib/api-cost-limit", () => ({ enforceApiCostLimits: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/audit/log", () => ({ logAudit: h.audit }));
vi.mock("@/lib/cache/keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache/keys")>()),
  invalidateWhatsappTemplateCatalog: h.invalidate,
}));
vi.mock("@/lib/meta-whatsapp/clone-message-templates", () => ({
  cloneMessageTemplatesBetweenClients: h.clone,
}));
vi.mock("@/lib/meta-whatsapp/resolve-templates-client", async () => {
  const { world } = await import("@/app/api/integrations/__tests__/harness");
  return {
    resolveMetaTemplatesClient: async (s: { organizationId: string | null; channelId?: string | null }) => {
      const id =
        s.channelId ??
        (world.db.table("channel").find((r) => r.organizationId === s.organizationId)?.id as string | undefined);
      const ch = world.db
        .table("channel")
        .find((r) => r.id === id && r.organizationId === s.organizationId && r.provider === "META_CLOUD_API");
      if (!ch || !id) {
        return {
          ok: false,
          response: NextResponse.json({ message: "Canal WhatsApp Cloud API não encontrado." }, { status: 404 }),
        };
      }
      return { ok: true, channelId: id, client: h.clients.get(id) };
    },
  };
});
vi.mock("@/services/automations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/automations")>()),
  createAutomation: h.createAutomation,
  updateAutomation: h.updateAutomation,
}));

import { getRequestContext } from "@/lib/request-context";
import {
  params,
  request,
  resetWorld,
  TOKEN_A,
  TOKEN_A_SEM_PERMISSAO,
  TOKEN_B,
  USER_A,
  USER_A_SEM_PERMISSAO,
  world,
} from "@/app/api/integrations/__tests__/harness";

import { PUT as putAutomacao } from "../automacoes/[id]/route";
import { POST as postEstado } from "../automacoes/[id]/estado/route";
import { GET as getAutomacoes, POST as postAutomacao } from "../automacoes/route";
import { POST as postUnica } from "../unica/route";
import { GET as getUnica, PUT as putUnica } from "../unica/[id]/route";
import { POST as postRotaEstado } from "../unica/[id]/rotas/[chave]/estado/route";
import { POST as postClonar } from "../modelos/clonar/route";
import { GET as getModelos, POST as postModelo } from "../modelos/route";

type Row = Record<string, unknown>;
type Auth = { token?: string };

const BASE = "/api/integrations/inscricao/regua";
const TOKEN_ADMIN = "eduit_org_a_role_admin";
const USER_ADMIN = {
  id: "user-admin",
  name: "inscricao-automatica",
  email: "admin@teste.local",
  role: "ADMIN",
  organizationId: "org-a",
  isSuperAdmin: false,
};

const BODY = {
  nome: "Régua · Prova liberada",
  descricao: "Envia o link da prova",
  tagName: "Prova liberada",
  templateName: "multipla_com_link_da_prova_v2",
  components: [{ type: "body", parameters: [{ type: "text", text: "{{contact.name | first}}" }] }],
  channelId: "channel-a",
};

const UNICA_BODY = {
  nome: "Régua única · Inscrição",
  channelId: "channel-a",
  rotas: [
    { chave: "prova", tagName: "Prova liberada", templateName: "link_prova", components: [{ type: "body", parameters: [] }] },
    { chave: "aprovado", tagName: "Aprovado", templateName: "aviso_aprovado", ligada: true },
  ],
};

function rotaParams(id: string, chave: string) {
  return { params: Promise.resolve({ id, chave }) };
}

function ctxOrg(): string {
  const org = getRequestContext()?.organizationId;
  if (!org) throw new Error("dublê sem organização no contexto");
  return org;
}

function withStepIds(steps: { id?: string; type: string; config: unknown }[]) {
  return steps.map((s, position) => ({ id: s.id ?? `step-${++world.seq}`, type: s.type, config: s.config, position }));
}

function fakeServices() {
  h.createAutomation.mockImplementation(async (data: Row) => {
    const organizationId = ctxOrg();
    const number = world.db.table("automation").filter((r) => r.organizationId === organizationId).length + 1;
    const row: Row = {
      id: `aut-${++world.seq}`,
      organizationId,
      number,
      name: String(data.name).trim(),
      description: data.description ?? null,
      triggerType: data.triggerType,
      triggerConfig: data.triggerConfig,
      active: data.active ?? false,
      updatedAt: new Date("2026-11-28T10:00:00Z"),
      steps: withStepIds((data.steps as { id?: string; type: string; config: unknown }[]) ?? []),
    };
    world.db.insert("automation", row);
    return { ...row };
  });
  h.updateAutomation.mockImplementation(async (id: string, data: Row) => {
    const row = world.db.table("automation").find((r) => r.id === id && r.organizationId === ctxOrg());
    if (!row) throw new Error("NOT_FOUND");
    const { steps, ...rest } = data;
    Object.assign(row, rest);
    if (steps) row.steps = withStepIds(steps as { id?: string; type: string; config: unknown }[]);
    return { ...row };
  });
}

function addAutomation(over: Row = {}): Row {
  const row: Row = {
    id: `aut-${++world.seq}`,
    organizationId: "org-a",
    number: 7,
    name: "Régua · Envio de documentos",
    description: null,
    triggerType: "tag_added",
    triggerConfig: { tagName: "Envio de documentos" },
    active: false,
    updatedAt: new Date("2026-11-20T12:00:00Z"),
    steps: [
      {
        id: "step-tpl",
        type: "send_whatsapp_template",
        config: {
          templateName: "envio_documentos",
          languageCode: "pt_BR",
          components: [],
          channelId: "channel-a",
          headerMediaUrl: "https://cdn.teste/doc.png",
          timeoutMs: 3_600_000,
        },
      },
      { id: "step-fim", type: "finish", config: { action: "stop" } },
    ],
    ...over,
  };
  world.db.insert("automation", row);
  return row;
}

/** Régua única já gravada: prova (ligada) e aprovado (desligada). */
function addUnica(over: Row = {}): Row {
  const tpl = (chave: string, templateName: string, extra: Row = {}) => ({
    templateName,
    languageCode: "pt_BR",
    components: [],
    channelId: "channel-a",
    reguaChave: chave,
    nextStepId: "fim",
    __hasExplicitEdges: true,
    ...extra,
  });
  const row: Row = {
    id: `aut-${++world.seq}`,
    organizationId: "org-a",
    number: 9,
    name: "Régua única",
    description: null,
    triggerType: "tag_added",
    triggerConfig: {
      reguaUnica: true,
      tagRoutes: [
        { id: "regua-prova", tagName: "Prova liberada", nextStepId: "s-prova" },
        { id: "regua-aprovado", tagName: "Aprovado" },
      ],
    },
    active: true,
    updatedAt: new Date("2026-11-20T12:00:00Z"),
    steps: [
      { id: "s-prova", type: "send_whatsapp_template", config: tpl("prova", "link_prova", { headerMediaUrl: "https://cdn.teste/p.png" }) },
      { id: "s-aprovado", type: "send_whatsapp_template", config: tpl("aprovado", "aviso_aprovado") },
      { id: "fim", type: "finish", config: { action: "stop", nextStepId: "__none__" } },
    ],
    ...over,
  };
  world.db.insert("automation", row);
  return row;
}

/**
 * Régua única no formato condição: gatilho `Prova liberada`, condição com os ramos
 * aprovado (desligado → finish) e prova (ligado → passo), nessa ordem.
 */
function addUnicaCondicao(over: Row = {}): Row {
  const tpl = (chave: string, templateName: string) => ({
    templateName,
    languageCode: "pt_BR",
    components: [],
    channelId: "channel-a",
    reguaChave: chave,
    nextStepId: "fim",
    __hasExplicitEdges: true,
  });
  const branch = (chave: string, tag: string, nextStepId: string) => ({
    id: `regua-${chave}`,
    label: tag,
    rules: [{ field: "deal.tags", op: "has_tag", value: tag }],
    nextStepId,
  });
  const row: Row = {
    id: `aut-${++world.seq}`,
    organizationId: "org-a",
    number: 11,
    name: "Régua única (condição)",
    description: null,
    triggerType: "tag_added",
    triggerConfig: { tagName: "Inscrição iniciada", reguaUnica: true, formato: "condicao" },
    active: true,
    updatedAt: new Date("2026-11-20T12:00:00Z"),
    steps: [
      {
        id: "s-cond",
        type: "condition",
        config: {
          branches: [branch("aprovado", "Aprovado", "fim"), branch("prova", "Prova liberada", "s-prova")],
          elseStepId: "fim",
        },
      },
      { id: "s-aprovado", type: "send_whatsapp_template", config: tpl("aprovado", "aviso_aprovado") },
      { id: "s-prova", type: "send_whatsapp_template", config: tpl("prova", "link_prova") },
      { id: "fim", type: "finish", config: { action: "stop", nextStepId: "__none__" } },
    ],
    ...over,
  };
  world.db.insert("automation", row);
  return row;
}

function addChannel(id: string, organizationId = "org-a", status = "CONNECTED") {
  world.db.insert("channel", {
    id,
    organizationId,
    name: id,
    provider: "META_CLOUD_API",
    type: "WHATSAPP",
    status,
    config: {},
  });
}

function metaClient(channelId: string): FakeMetaClient {
  const c: FakeMetaClient = {
    wabaId: `waba-${channelId}`,
    listMessageTemplates: vi.fn(async () => ({ data: [] })),
    createMessageTemplate: vi.fn(async () => ({ id: "tpl-1", status: "PENDING", category: "UTILITY" })),
  };
  h.clients.set(channelId, c);
  return c;
}

const automationRow = (id: string) => world.db.table("automation").find((r) => r.id === id);
const send = (path: string, method: string, auth: Auth, body?: unknown) =>
  request(path, { method, token: auth.token, body });

beforeEach(() => {
  resetWorld();
  world.tokens.set(TOKEN_ADMIN, USER_ADMIN);
  world.permissions.set(USER_ADMIN.id, ["*"]);
  h.createAutomation.mockReset();
  h.updateAutomation.mockReset();
  fakeServices();
  h.audit.mockClear();
  h.invalidate.mockClear();
  h.clone.mockReset().mockResolvedValue({ created: [{ name: "x" }], skipped: [], failed: [], targetWabaId: "waba-channel-a2" });
  h.clients.clear();
  metaClient("channel-a");
  metaClient("channel-b");
});

// ── Autenticação e permissão (todas as rotas) ───────────────────────────

type RouteCase = {
  name: string;
  permission: string;
  /** Rotas que ligam/desligam pedem mais esta. */
  also?: string;
  okStatus: number;
  call: (auth: Auth, automationId: string) => Promise<Response>;
};

const ROUTES: RouteCase[] = [
  {
    name: "GET /automacoes",
    permission: "automation:view",
    okStatus: 200,
    call: (a, id) => getAutomacoes(request(`${BASE}/automacoes?ids=${id}`, a)),
  },
  {
    name: "POST /automacoes",
    permission: "automation:create",
    okStatus: 201,
    call: (a) => postAutomacao(send(`${BASE}/automacoes`, "POST", a, BODY)),
  },
  {
    name: "PUT /automacoes/:id",
    permission: "automation:edit",
    okStatus: 200,
    call: (a, id) => putAutomacao(send(`${BASE}/automacoes/${id}`, "PUT", a, BODY), params(id)),
  },
  {
    name: "POST /automacoes/:id/estado",
    permission: "automation:edit",
    also: "automation:publish",
    okStatus: 200,
    call: (a, id) => postEstado(send(`${BASE}/automacoes/${id}/estado`, "POST", a, { ativa: true }), params(id)),
  },
  {
    name: "POST /unica",
    permission: "automation:create",
    okStatus: 201,
    call: (a) => postUnica(send(`${BASE}/unica`, "POST", a, UNICA_BODY)),
  },
  {
    name: "GET /unica/:id",
    permission: "automation:view",
    okStatus: 200,
    call: (a, id) => getUnica(request(`${BASE}/unica/${id}`, a), params(id)),
  },
  {
    name: "PUT /unica/:id",
    permission: "automation:edit",
    okStatus: 200,
    call: (a, id) => putUnica(send(`${BASE}/unica/${id}`, "PUT", a, UNICA_BODY), params(id)),
  },
  {
    name: "POST /unica/:id/rotas/:chave/estado",
    permission: "automation:edit",
    also: "automation:publish",
    okStatus: 200,
    call: (a, id) =>
      postRotaEstado(send(`${BASE}/unica/${id}/rotas/prova/estado`, "POST", a, { ligada: true }), rotaParams(id, "prova")),
  },
  {
    name: "GET /modelos",
    permission: "template:view",
    okStatus: 200,
    call: (a) => getModelos(request(`${BASE}/modelos?channelId=channel-a`, a)),
  },
];

describe.each(ROUTES)("$name", (route) => {
  it("401 sem credencial e com Bearer inválido", async () => {
    const id = String((route.name.includes("/unica") ? addUnica({ active: false }) : addAutomation()).id);
    for (const auth of [{}, { token: "eduit_nao_existe" }]) {
      const res = await route.call(auth, id);
      expect(res.status).toBe(401);
    }
  });

  it("sessão de admin sem token → 401 bearer_required", async () => {
    world.session = { user: { ...USER_A, role: "ADMIN" } };
    const res = await route.call({}, String((route.name.includes("/unica") ? addUnica({ active: false }) : addAutomation()).id));
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("bearer_required");
    expect(h.createAutomation).not.toHaveBeenCalled();
    expect(h.updateAutomation).not.toHaveBeenCalled();
  });

  it("token sem permissão → 403 com required, nada grava", async () => {
    const id = String((route.name.includes("/unica") ? addUnica({ active: false }) : addAutomation()).id);
    const res = await route.call({ token: TOKEN_A_SEM_PERMISSAO }, id);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: "Acesso negado.", required: route.permission });
    expect(h.createAutomation).not.toHaveBeenCalled();
    expect(h.updateAutomation).not.toHaveBeenCalled();
    expect(automationRow(id)?.active).toBe(false);
  });

  it("a permissão exata basta", async () => {
    world.permissions.set(USER_A_SEM_PERMISSAO.id, [route.permission, ...(route.also ? [route.also] : [])]);
    const res = await route.call({ token: TOKEN_A_SEM_PERMISSAO }, String((route.name.includes("/unica") ? addUnica({ active: false }) : addAutomation()).id));
    expect(res.status).toBe(route.okStatus);
  });

  it("token de usuário ADMIN passa", async () => {
    const res = await route.call({ token: TOKEN_ADMIN }, String((route.name.includes("/unica") ? addUnica({ active: false }) : addAutomation()).id));
    expect(res.status).toBe(route.okStatus);
  });
});

describe.each(ROUTES.filter((r) => r.also))("$name liga/desliga", (route) => {
  it("sem a segunda permissão → 403 e o estado não muda", async () => {
    world.permissions.set(USER_A_SEM_PERMISSAO.id, [route.permission]);
    const id = String((route.name.includes("/unica") ? addUnica({ active: false }) : addAutomation()).id);
    const res = await route.call({ token: TOKEN_A_SEM_PERMISSAO }, id);
    expect(res.status).toBe(403);
    expect((await res.json()).required).toBe(route.also);
    expect(automationRow(id)?.active).toBe(false);
  });
});

describe("automação da régua: `ativa` no corpo exige automation:publish só quando muda", () => {
  const token = TOKEN_A_SEM_PERMISSAO;

  it("criar ligada → 403; criar desligada passa", async () => {
    world.permissions.set(USER_A_SEM_PERMISSAO.id, ["automation:create"]);
    const on = await postAutomacao(send(`${BASE}/automacoes`, "POST", { token }, { ...BODY, ativa: true }));
    expect(on.status).toBe(403);
    expect(h.createAutomation).not.toHaveBeenCalled();
    expect((await postAutomacao(send(`${BASE}/automacoes`, "POST", { token }, { ...BODY, ativa: false }))).status).toBe(201);
  });

  it("regravar mudando o estado → 403; com o mesmo estado passa", async () => {
    world.permissions.set(USER_A_SEM_PERMISSAO.id, ["automation:edit"]);
    const id = String(addAutomation({ active: false }).id);
    const put = (ativa: boolean) =>
      putAutomacao(send(`${BASE}/automacoes/${id}`, "PUT", { token }, { ...BODY, ativa }), params(id));
    expect((await put(true)).status).toBe(403);
    expect(h.updateAutomation).not.toHaveBeenCalled();
    expect((await put(false)).status).toBe(200);
  });
});

describe("modelos (escrita): ADMIN/MANAGER ou template:submit_meta", () => {
  const writes = [
    {
      name: "POST /modelos",
      call: (a: Auth) =>
        postModelo(send(`${BASE}/modelos`, "POST", a, { name: "aviso_regua", category: "UTILITY", body: "Olá, tudo certo." })),
      okStatus: 201,
    },
    {
      name: "POST /modelos/clonar",
      call: (a: Auth) =>
        postClonar(
          send(`${BASE}/modelos/clonar`, "POST", a, { sourceChannelId: "channel-a", targetChannelId: "channel-a2" }),
        ),
      okStatus: 200,
    },
  ];

  beforeEach(() => {
    addChannel("channel-a2");
    metaClient("channel-a2");
  });

  it.each(writes)("$name: ADMIN passa", async (w) => {
    expect((await w.call({ token: TOKEN_ADMIN })).status).toBe(w.okStatus);
  });

  it.each(writes)("$name: MANAGER só com template:view passa (regra da tela)", async (w) => {
    world.tokens.set("eduit_manager", { ...USER_A_SEM_PERMISSAO, id: "user-manager", role: "MANAGER" });
    world.permissions.set("user-manager", ["template:view"]);
    expect((await w.call({ token: "eduit_manager" })).status).toBe(w.okStatus);
  });

  it.each(writes)("$name: MEMBER com template:view mas sem submit_meta → 403", async (w) => {
    world.permissions.set(USER_A_SEM_PERMISSAO.id, ["template:view"]);
    const res = await w.call({ token: TOKEN_A_SEM_PERMISSAO });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: "Acesso negado.", required: "template:submit_meta" });
    expect(h.clients.get("channel-a")!.createMessageTemplate).not.toHaveBeenCalled();
    expect(h.clone).not.toHaveBeenCalled();
  });

  it.each(writes)("$name: MEMBER com template:view + submit_meta passa", async (w) => {
    world.permissions.set(USER_A_SEM_PERMISSAO.id, ["template:view", "template:submit_meta"]);
    expect((await w.call({ token: TOKEN_A_SEM_PERMISSAO })).status).toBe(w.okStatus);
  });

  it.each(writes)("$name: sem token → 401", async (w) => {
    expect((await w.call({})).status).toBe(401);
  });
});

// ── Montagem da automação ───────────────────────────────────────────────

describe("POST /automacoes — montagem", () => {
  it("monta tag_added → send_whatsapp_template → finish, desligada por padrão", async () => {
    const res = await postAutomacao(send(`${BASE}/automacoes`, "POST", { token: TOKEN_A }, BODY));
    expect(res.status).toBe(201);

    expect(h.createAutomation).toHaveBeenCalledTimes(1);
    const input = h.createAutomation.mock.calls[0][0];
    expect(input).toMatchObject({
      name: "Régua · Prova liberada",
      description: "Envia o link da prova",
      triggerType: "tag_added",
      triggerConfig: { tagName: "Prova liberada" },
      active: false,
    });
    expect(input.steps).toHaveLength(2);
    expect(input.steps[0]).toEqual({
      type: "send_whatsapp_template",
      config: {
        templateName: "multipla_com_link_da_prova_v2",
        languageCode: "pt_BR",
        components: BODY.components,
        channelId: "channel-a",
        failureAction: "stop",
        failureGotoStepId: "",
        timeoutMs: 86_400_000,
        timeoutAction: "continue",
        timeoutGotoStepId: "",
      },
    });
    expect(input.steps[1]).toEqual({ type: "finish", config: { action: "stop" } });

    const { automacao } = await res.json();
    expect(automacao).toMatchObject({
      nome: "Régua · Prova liberada",
      ativa: false,
      formatoRegua: true,
      triggerType: "tag_added",
      triggerConfig: { tagName: "Prova liberada" },
      ultimoEnvio: null,
    });
    expect(automacao.passos.map((p: Row) => p.tipo)).toEqual(["send_whatsapp_template", "finish"]);
    expect(automacao.passos[0]).toMatchObject({
      templateName: "multipla_com_link_da_prova_v2",
      languageCode: "pt_BR",
      components: BODY.components,
      channelId: "channel-a",
    });
  });

  it.each([
    [{ channelScope: "all" }, { channelScope: "all", channelIds: [], channelId: "" }],
    [{ channelIds: ["channel-a"] }, { channelScope: "selected", channelIds: ["channel-a"], channelId: "channel-a" }],
    [
      { channelIds: ["channel-a", "channel-a2", "channel-a"] },
      { channelScope: "selected", channelIds: ["channel-a", "channel-a2"], channelId: "" },
    ],
  ])("canal %j vira %j no passo", async (canal, expected) => {
    addChannel("channel-a2");
    const { channelId: _drop, ...rest } = BODY;
    const res = await postAutomacao(send(`${BASE}/automacoes`, "POST", { token: TOKEN_A }, { ...rest, ...canal }));
    expect(res.status).toBe(201);
    expect(h.createAutomation.mock.calls[0][0].steps[0].config).toMatchObject(expected);
  });

  it("ativa: true com 2 canais conectados e sem canal → 400 MISSING_CHANNEL e não cria", async () => {
    addChannel("channel-a2");
    const { channelId: _drop, ...semCanal } = BODY;
    const res = await postAutomacao(
      send(`${BASE}/automacoes`, "POST", { token: TOKEN_A }, { ...semCanal, ativa: true }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP" });
    expect(h.createAutomation).not.toHaveBeenCalled();
  });

  it("ativa: true com 2 canais e canal escolhido → cria ligada", async () => {
    addChannel("channel-a2");
    const res = await postAutomacao(send(`${BASE}/automacoes`, "POST", { token: TOKEN_A }, { ...BODY, ativa: true }));
    expect(res.status).toBe(201);
    expect(h.createAutomation.mock.calls[0][0].active).toBe(true);
    expect((await res.json()).automacao.ativa).toBe(true);
  });

  it("ativa: true com um canal só e sem canal no passo → cria (regra do toggle)", async () => {
    const { channelId: _drop, ...semCanal } = BODY;
    const res = await postAutomacao(
      send(`${BASE}/automacoes`, "POST", { token: TOKEN_A }, { ...semCanal, ativa: true }),
    );
    expect(res.status).toBe(201);
  });

  it("desligada não passa pela checagem de canal", async () => {
    addChannel("channel-a2");
    const { channelId: _drop, ...semCanal } = BODY;
    const res = await postAutomacao(send(`${BASE}/automacoes`, "POST", { token: TOKEN_A }, semCanal));
    expect(res.status).toBe(201);
  });

  it("canal de outra organização → 400 CANAL_INVALIDO", async () => {
    const res = await postAutomacao(
      send(`${BASE}/automacoes`, "POST", { token: TOKEN_A }, { ...BODY, channelId: "channel-b" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "CANAL_INVALIDO", channelIds: ["channel-b"] });
    expect(h.createAutomation).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...BODY, nome: "" }, /nome/],
    [{ ...BODY, tagName: " " }, /tagName/],
    [{ ...BODY, templateName: "Prova Liberada" }, /templateName/],
    [{ ...BODY, components: "x" }, /components/],
    [{ ...BODY, components: ["x"] }, /components/],
    [{ ...BODY, ativa: "sim" }, /ativa/],
    [{ ...BODY, channelScope: "algum" }, /channelScope/],
    [{ ...BODY, channelScope: "all" }, /channelScope/],
    [{ ...BODY, channelIds: [] }, /channelIds/],
  ])("400 para corpo inválido %#", async (body, msg) => {
    const res = await postAutomacao(send(`${BASE}/automacoes`, "POST", { token: TOKEN_A }, body));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(msg);
    expect(h.createAutomation).not.toHaveBeenCalled();
  });
});

describe("PUT /automacoes/:id", () => {
  it("reaproveita os ids dos passos e preserva a config quando o modelo é o mesmo", async () => {
    const id = String(addAutomation({ active: true }).id);
    const res = await putAutomacao(
      send(`${BASE}/automacoes/${id}`, "PUT", { token: TOKEN_A }, {
        ...BODY,
        tagName: "Envio de documentos 2",
        templateName: "envio_documentos",
        channelId: undefined,
        channelScope: "all",
      }),
      params(id),
    );
    expect(res.status).toBe(200);
    const [calledId, input] = h.updateAutomation.mock.calls[0];
    expect(calledId).toBe(id);
    expect(input).not.toHaveProperty("active");
    expect(input.triggerConfig).toEqual({ tagName: "Envio de documentos 2" });
    expect(input.steps[0]).toMatchObject({
      id: "step-tpl",
      type: "send_whatsapp_template",
      config: {
        templateName: "envio_documentos",
        headerMediaUrl: "https://cdn.teste/doc.png",
        timeoutMs: 3_600_000,
        channelScope: "all",
        channelId: "",
      },
    });
    expect(input.steps[1]).toEqual({ id: "step-fim", type: "finish", config: { action: "stop" } });
    expect(automationRow(id)?.active).toBe(true);
  });

  it("modelo trocado: config do passo recomeça do padrão (sem mídia do modelo antigo)", async () => {
    const id = String(addAutomation().id);
    await putAutomacao(send(`${BASE}/automacoes/${id}`, "PUT", { token: TOKEN_A }, BODY), params(id));
    const cfg = h.updateAutomation.mock.calls[0][1].steps[0].config;
    expect(cfg.templateName).toBe("multipla_com_link_da_prova_v2");
    expect(cfg).not.toHaveProperty("headerMediaUrl");
    expect(cfg.timeoutMs).toBe(86_400_000);
  });

  it("aceita o número da automação e grava ativa quando enviada", async () => {
    const id = String(addAutomation().id);
    const res = await putAutomacao(
      send(`${BASE}/automacoes/7`, "PUT", { token: TOKEN_A }, { ...BODY, ativa: true }),
      params("7"),
    );
    expect(res.status).toBe(200);
    expect(h.updateAutomation.mock.calls[0][0]).toBe(id);
    expect(h.updateAutomation.mock.calls[0][1].active).toBe(true);
  });

  it("automação que fica ativa sem canal, com 2 canais → 400 e não grava", async () => {
    addChannel("channel-a2");
    const id = String(addAutomation({ active: true }).id);
    const { channelId: _drop, ...semCanal } = BODY;
    const res = await putAutomacao(send(`${BASE}/automacoes/${id}`, "PUT", { token: TOKEN_A }, semCanal), params(id));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP");
    expect(h.updateAutomation).not.toHaveBeenCalled();
  });

  it("automação fora do formato da régua → 409 sem substituirPassos; com ele, regrava", async () => {
    const id = String(
      addAutomation({
        triggerType: "stage_changed",
        steps: [
          { id: "s1", type: "webhook", config: { url: "https://svc.teste" } },
          { id: "s2", type: "delay", config: { ms: 1000 } },
        ],
      }).id,
    );
    const blocked = await putAutomacao(send(`${BASE}/automacoes/${id}`, "PUT", { token: TOKEN_A }, BODY), params(id));
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      code: "FORMATO_NAO_REGUA",
      triggerType: "stage_changed",
      passos: ["webhook", "delay"],
    });
    expect(h.updateAutomation).not.toHaveBeenCalled();

    const ok = await putAutomacao(
      send(`${BASE}/automacoes/${id}`, "PUT", { token: TOKEN_A }, { ...BODY, substituirPassos: true }),
      params(id),
    );
    expect(ok.status).toBe(200);
    expect(h.updateAutomation.mock.calls[0][1]).toMatchObject({
      triggerType: "tag_added",
      triggerConfig: { tagName: "Prova liberada" },
    });
    expect(h.updateAutomation.mock.calls[0][1].steps.map((s: Row) => s.type)).toEqual([
      "send_whatsapp_template",
      "finish",
    ]);
  });

  it("token de outra organização → 404 e nada muda", async () => {
    const id = String(addAutomation().id);
    const res = await putAutomacao(send(`${BASE}/automacoes/${id}`, "PUT", { token: TOKEN_B }, BODY), params(id));
    expect(res.status).toBe(404);
    expect(h.updateAutomation).not.toHaveBeenCalled();
  });
});

// ── Leitura ─────────────────────────────────────────────────────────────

describe("GET /automacoes", () => {
  it("resume passos e traz o último envio com sucesso do passo de modelo", async () => {
    const id = String(addAutomation({ active: true }).id);
    world.db.insert("deal", { id: "deal-1", organizationId: "org-a", number: 4521, title: "Ana" });
    world.db.insert(
      "automationLog",
      {
        id: "log-1",
        organizationId: "org-a",
        automationId: id,
        stepId: "step-tpl",
        stepType: "send_whatsapp_template",
        status: "SUCCESS",
        dealId: "deal-0",
        executedAt: new Date("2026-11-25T09:00:00Z"),
      },
      {
        id: "log-2",
        organizationId: "org-a",
        automationId: id,
        stepId: "step-tpl",
        stepType: "send_whatsapp_template",
        status: "SUCCESS",
        dealId: "deal-1",
        executedAt: new Date("2026-11-27T15:30:00Z"),
      },
      {
        id: "log-3",
        organizationId: "org-a",
        automationId: id,
        stepId: "step-tpl",
        stepType: "send_whatsapp_template",
        status: "FAILED",
        dealId: "deal-1",
        executedAt: new Date("2026-11-28T08:00:00Z"),
      },
    );

    const res = await getAutomacoes(request(`${BASE}/automacoes?ids=${id}`, { token: TOKEN_A }));
    expect(res.status).toBe(200);
    const { automacoes } = await res.json();
    expect(automacoes).toHaveLength(1);
    expect(automacoes[0]).toMatchObject({
      id,
      found: true,
      automationId: id,
      number: 7,
      nome: "Régua · Envio de documentos",
      ativa: true,
      formatoRegua: true,
      triggerType: "tag_added",
      triggerConfig: { tagName: "Envio de documentos" },
      ultimoEnvio: {
        executedAt: "2026-11-27T15:30:00.000Z",
        dealId: "deal-1",
        dealNumber: 4521,
        stepId: "step-tpl",
      },
    });
    expect(automacoes[0].passos).toEqual([
      {
        id: "step-tpl",
        tipo: "send_whatsapp_template",
        templateName: "envio_documentos",
        languageCode: "pt_BR",
        components: [],
        channelScope: null,
        channelIds: [],
        channelId: "channel-a",
      },
      { id: "step-fim", tipo: "finish" },
    ]);
  });

  it("id inexistente ou de outra org → found false; número da automação funciona; repetidos contam uma vez", async () => {
    const mine = String(addAutomation().id);
    const other = String(addAutomation({ organizationId: "org-b", number: 3 }).id);
    const res = await getAutomacoes(
      request(`${BASE}/automacoes?ids=${mine},nao_existe,${other},7,${mine}`, { token: TOKEN_A }),
    );
    const { automacoes } = await res.json();
    expect(automacoes.map((a: Row) => [a.id, a.found])).toEqual([
      [mine, true],
      ["nao_existe", false],
      [other, false],
      ["7", true],
    ]);
    expect(automacoes[1].error.code).toBe("NOT_FOUND");
  });

  it("?lista=1 devolve as automações da org pelo nome (sem as de outra org)", async () => {
    const b = addAutomation({ name: "Webhook inscrição", number: 2, triggerType: "stage_changed", triggerConfig: { stageId: "st-1" }, active: true });
    const a = addAutomation({ name: "Aviso de aprovado", number: 3 });
    addAutomation({ organizationId: "org-b", name: "De outra org", number: 9 });
    const res = await getAutomacoes(request(`${BASE}/automacoes?lista=1`, { token: TOKEN_A }));
    expect(res.status).toBe(200);
    const { lista } = await res.json();
    expect(lista.map((x: Row) => x.nome)).toEqual(["Aviso de aprovado", "Webhook inscrição"]);
    expect(lista[0]).toEqual({ automationId: a.id, number: 3, nome: "Aviso de aprovado", ativa: false, triggerType: "tag_added", tagName: "Envio de documentos" });
    expect(lista[1]).toMatchObject({ automationId: b.id, ativa: true, triggerType: "stage_changed", tagName: null });
  });

  it("400 sem ids ou com mais de 50", async () => {
    expect((await getAutomacoes(request(`${BASE}/automacoes`, { token: TOKEN_A }))).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `a${i}`).join(",");
    expect((await getAutomacoes(request(`${BASE}/automacoes?ids=${many}`, { token: TOKEN_A }))).status).toBe(400);
  });
});

// ── Estado ──────────────────────────────────────────────────────────────

describe("POST /automacoes/:id/estado", () => {
  const estado = (id: string, ativa: unknown, token = TOKEN_A) =>
    postEstado(send(`${BASE}/automacoes/${id}/estado`, "POST", { token }, { ativa }), params(id));

  it("liga, audita e repetir não muda nada", async () => {
    const id = String(addAutomation({ active: false }).id);
    const first = await estado(id, true);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      ok: true,
      automationId: id,
      ativaAnterior: false,
      ativa: true,
      mudou: true,
      propagacaoMaxMs: 45_000,
    });
    expect(automationRow(id)?.active).toBe(true);
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: "automation",
        entityId: id,
        before: { active: false },
        after: { active: true },
        metadata: expect.objectContaining({ source: "integration:inscricao-regua", actorType: "INTEGRATION" }),
      }),
    );

    const second = await (await estado(id, true)).json();
    expect(second).toMatchObject({ ativaAnterior: true, ativa: true, mudou: false });
    expect(h.audit).toHaveBeenCalledTimes(1);
  });

  it("desliga sem passar pela checagem de canal", async () => {
    addChannel("channel-a2");
    const id = String(
      addAutomation({
        active: true,
        steps: [{ id: "t", type: "send_whatsapp_template", config: { templateName: "x" } }],
      }).id,
    );
    const body = await (await estado(id, false)).json();
    expect(body).toMatchObject({ ativa: false, mudou: true, propagacaoMaxMs: 10_000 });
    expect(automationRow(id)?.active).toBe(false);
  });

  it("ligar sem canal no passo, com 2 canais → 400 MISSING_CHANNEL e continua desligada", async () => {
    addChannel("channel-a2");
    const id = String(
      addAutomation({
        active: false,
        steps: [{ id: "t", type: "send_whatsapp_template", config: { templateName: "x" } }],
      }).id,
    );
    const res = await estado(id, true);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP" });
    expect(automationRow(id)?.active).toBe(false);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("outra organização → 404; ativa não booleana → 400", async () => {
    const id = String(addAutomation().id);
    expect((await estado(id, true, TOKEN_B)).status).toBe(404);
    expect(automationRow(id)?.active).toBe(false);
    expect((await estado(id, "sim")).status).toBe(400);
  });
});

// ── Modelos ─────────────────────────────────────────────────────────────

describe("GET /modelos", () => {
  it("percorre as páginas e devolve os campos da régua", async () => {
    const c = h.clients.get("channel-a")!;
    c.listMessageTemplates
      .mockResolvedValueOnce({
        data: [
          {
            id: "1",
            name: "multipla_com_link_da_prova_v2",
            status: "APPROVED",
            language: "pt_BR",
            category: "UTILITY",
            components: [{ type: "BODY", text: "Olá {{1}}" }],
          },
        ],
        paging: { next: "https://graph/next", cursors: { after: "CUR1" } },
      })
      .mockResolvedValueOnce({
        data: [{ id: "2", name: "envio_documentos", status: "REJECTED", rejected_reason: "INVALID_FORMAT" }],
        paging: { cursors: { after: "CUR2" } },
      });

    const res = await getModelos(request(`${BASE}/modelos?channelId=channel-a`, { token: TOKEN_A }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(c.listMessageTemplates).toHaveBeenNthCalledWith(1, { limit: 500, after: undefined });
    expect(c.listMessageTemplates).toHaveBeenNthCalledWith(2, { limit: 500, after: "CUR1" });
    expect(body).toMatchObject({ channelId: "channel-a", total: 2, truncado: false });
    expect(body.modelos[0]).toMatchObject({
      name: "multipla_com_link_da_prova_v2",
      status: "APPROVED",
      language: "pt_BR",
      category: "UTILITY",
      components: [{ type: "BODY", text: "Olá {{1}}" }],
      rejected_reason: null,
    });
    expect(body.modelos[1]).toMatchObject({ name: "envio_documentos", status: "REJECTED", rejected_reason: "INVALID_FORMAT" });
  });

  it("canal de outra organização → 404", async () => {
    const res = await getModelos(request(`${BASE}/modelos?channelId=channel-b`, { token: TOKEN_A }));
    expect(res.status).toBe(404);
    expect(h.clients.get("channel-b")!.listMessageTemplates).not.toHaveBeenCalled();
  });
});

describe("POST /modelos", () => {
  const criar = (body: unknown) => postModelo(send(`${BASE}/modelos`, "POST", { token: TOKEN_A }, body));

  it("monta o payload assistido e envia para a Meta", async () => {
    const res = await criar({
      name: "Prova-Liberada",
      category: "utility",
      body: "Olá {{1}}, sua prova está liberada: {{2}}.",
      bodyExamples: { "1": "Ana", "2": "https://prova.teste/abc" },
      buttons: [{ type: "URL", text: "Fazer prova", url: "https://prova.teste/{{1}}", example: ["abc"] }],
      channelId: "channel-a",
    });
    expect(res.status).toBe(201);
    expect(h.clients.get("channel-a")!.createMessageTemplate).toHaveBeenCalledWith({
      name: "prova_liberada",
      language: "pt_BR",
      category: "UTILITY",
      parameter_format: "POSITIONAL",
      components: [
        {
          type: "BODY",
          text: "Olá {{1}}, sua prova está liberada: {{2}}.",
          example: { body_text: [["Ana", "https://prova.teste/abc"]] },
        },
        {
          type: "BUTTONS",
          buttons: [{ type: "URL", text: "Fazer prova", url: "https://prova.teste/{{1}}", example: ["abc"] }],
        },
      ],
    });
    expect(h.invalidate).toHaveBeenCalledWith("org-a", "waba-channel-a");
    expect(await res.json()).toMatchObject({ channelId: "channel-a", name: "prova_liberada", modelo: { status: "PENDING" } });
  });

  it.each([
    [{ name: "x y", category: "UTILITY", body: "Oi" }, /Nome/],
    [{ name: "ok", category: "PROMO", body: "Oi" }, /Categoria/],
    [{ name: "ok", category: "UTILITY", body: "" }, /corpo/],
    [{ name: "ok", category: "UTILITY", body: "Olá {{1}} tudo bem" }, /exemplo/],
    [{ name: "ok", category: "UTILITY", body: "{{1}} começou" , bodyExamples: { "1": "a" } }, /começar/],
    [{ name: "ok", category: "UTILITY", body: "Oi", headerFormat: "IMAGE" }, /tela do crm1/],
    [{ name: "ok", category: "UTILITY", body: "Oi", buttons: [{}] }, /botão/],
  ])("400 sem chamar a Meta %#", async (body, msg) => {
    const res = await criar(body);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(msg);
    expect(h.clients.get("channel-a")!.createMessageTemplate).not.toHaveBeenCalled();
  });

  it("recusa da Meta → 502 com a mensagem", async () => {
    h.clients.get("channel-a")!.createMessageTemplate.mockRejectedValue(new Error("Template name already exists"));
    const res = await criar({ name: "ok", category: "UTILITY", body: "Oi" });
    expect(res.status).toBe(502);
    expect((await res.json()).message).toMatch(/already exists/);
    expect(h.invalidate).not.toHaveBeenCalled();
  });
});

describe("POST /modelos/clonar", () => {
  const clonar = (body: unknown) => postClonar(send(`${BASE}/modelos/clonar`, "POST", { token: TOKEN_A }, body));

  beforeEach(() => {
    addChannel("channel-a2");
    metaClient("channel-a2");
  });

  it("clona entre as WABAs dos dois canais e derruba o cache do destino", async () => {
    const res = await clonar({ sourceChannelId: "channel-a", targetChannelId: "channel-a2", skipNames: ["hello_world"] });
    expect(res.status).toBe(200);
    expect(h.clone).toHaveBeenCalledWith({
      source: h.clients.get("channel-a"),
      target: h.clients.get("channel-a2"),
      skipNames: ["hello_world"],
    });
    expect(h.invalidate).toHaveBeenCalledWith("org-a", "waba-channel-a2");
    expect(await res.json()).toMatchObject({ sourceChannelId: "channel-a", targetChannelId: "channel-a2" });
  });

  it.each([
    [{ sourceChannelId: "channel-a" }, 400],
    [{ sourceChannelId: "channel-a", targetChannelId: "channel-a" }, 400],
    [{ sourceChannelId: "channel-a", targetChannelId: "channel-a2", skipNames: "x" }, 400],
    [{ sourceChannelId: "channel-a", targetChannelId: "channel-b" }, 404],
  ])("%j → %i sem clonar", async (body, status) => {
    expect((await clonar(body)).status).toBe(status);
    expect(h.clone).not.toHaveBeenCalled();
  });

  it("mesma WABA nos dois canais → 400", async () => {
    h.clients.get("channel-a2")!.wabaId = "waba-channel-a";
    const res = await clonar({ sourceChannelId: "channel-a", targetChannelId: "channel-a2" });
    expect(res.status).toBe(400);
    expect(h.clone).not.toHaveBeenCalled();
  });
});

// ── Régua única ─────────────────────────────────────────────────────────

describe("POST /unica", () => {
  it("cria desligada, com ids gerados e rotas apontando para os passos", async () => {
    // `ativa` no corpo é ignorado: a régua única sempre nasce desligada.
    const res = await postUnica(send(`${BASE}/unica`, "POST", { token: TOKEN_A }, { ...UNICA_BODY, ativa: true }));
    expect(res.status).toBe(201);

    const input = h.createAutomation.mock.calls[0][0];
    expect(input.active).toBe(false);
    expect(input.triggerType).toBe("tag_added");
    expect(input.steps.map((s: Row) => s.type)).toEqual(["send_whatsapp_template", "send_whatsapp_template", "finish"]);
    const [prova, aprovado, fim] = input.steps;
    for (const s of input.steps) expect(typeof s.id).toBe("string");
    expect(new Set(input.steps.map((s: Row) => s.id)).size).toBe(3);

    expect(prova.config).toMatchObject({
      templateName: "link_prova",
      reguaChave: "prova",
      channelId: "channel-a",
      nextStepId: fim.id,
      __hasExplicitEdges: true,
    });
    expect(fim.config).toMatchObject({ nextStepId: "__none__" });
    expect(input.triggerConfig).toEqual({
      reguaUnica: true,
      tagRoutes: [
        { id: "regua-prova", tagName: "Prova liberada" },
        { id: "regua-aprovado", tagName: "Aprovado", nextStepId: aprovado.id },
      ],
    });

    const { automacao } = await res.json();
    expect(automacao).toMatchObject({ ativa: false, formatoUnica: true });
    expect(automacao.rotas.map((r: Row) => [r.chave, r.tagName, r.ligada, r.stepId])).toEqual([
      ["prova", "Prova liberada", false, prova.id],
      ["aprovado", "Aprovado", true, aprovado.id],
    ]);
    expect(automacao.rotas[0]).toMatchObject({ templateName: "link_prova", channelId: "channel-a", ultimoEnvio: null });
  });

  it("canal de outra organização → 400 CANAL_INVALIDO", async () => {
    const res = await postUnica(send(`${BASE}/unica`, "POST", { token: TOKEN_A }, { ...UNICA_BODY, channelId: "channel-b" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "CANAL_INVALIDO" });
    expect(h.createAutomation).not.toHaveBeenCalled();
  });

  const rota = (over: Row = {}) => ({ chave: "x", tagName: "Tag X", templateName: "modelo_x", ...over });
  it.each([
    [{ ...UNICA_BODY, nome: "" }, /nome/],
    [{ ...UNICA_BODY, rotas: [] }, /rotas/],
    [{ ...UNICA_BODY, rotas: "x" }, /rotas/],
    [{ ...UNICA_BODY, rotas: Array.from({ length: 31 }, (_, i) => rota({ chave: `r${i}`, tagName: `t${i}` })) }, /no máximo 30/],
    [{ ...UNICA_BODY, rotas: [rota({ chave: "1abc" })] }, /chave/],
    [{ ...UNICA_BODY, rotas: [rota({ chave: "com espaço" })] }, /chave/],
    [{ ...UNICA_BODY, rotas: [rota(), rota({ tagName: "Outra" })] }, /chave "x" repetida/],
    [{ ...UNICA_BODY, rotas: [rota(), rota({ chave: "y", tagName: "tag x" })] }, /tagName "tag x" repetido/],
    [{ ...UNICA_BODY, rotas: [rota({ tagName: " " })] }, /tagName/],
    [{ ...UNICA_BODY, rotas: [rota({ templateName: "Modelo X" })] }, /templateName/],
    [{ ...UNICA_BODY, rotas: [rota({ components: "x" })] }, /components/],
    [{ ...UNICA_BODY, rotas: [rota({ ligada: "sim" })] }, /ligada/],
    [{ ...UNICA_BODY, channelScope: "all" }, /channelScope/],
  ])("400 para corpo inválido %#", async (body, msg) => {
    const res = await postUnica(send(`${BASE}/unica`, "POST", { token: TOKEN_A }, body));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(msg);
    expect(h.createAutomation).not.toHaveBeenCalled();
  });
});

describe("GET /unica/:id", () => {
  it("resume rotas, estado e o último envio de cada passo; aceita o número", async () => {
    const id = String(addUnica().id);
    world.db.insert("deal", { id: "deal-1", organizationId: "org-a", number: 4521, title: "Ana" });
    world.db.insert(
      "automationLog",
      {
        id: "l1",
        organizationId: "org-a",
        automationId: id,
        stepId: "s-prova",
        stepType: "send_whatsapp_template",
        status: "SUCCESS",
        dealId: "deal-0",
        executedAt: new Date("2026-11-25T09:00:00Z"),
      },
      {
        id: "l2",
        organizationId: "org-a",
        automationId: id,
        stepId: "s-prova",
        stepType: "send_whatsapp_template",
        status: "SUCCESS",
        dealId: "deal-1",
        executedAt: new Date("2026-11-27T15:30:00Z"),
      },
      {
        id: "l3",
        organizationId: "org-a",
        automationId: id,
        stepId: "s-aprovado",
        stepType: "send_whatsapp_template",
        status: "FAILED",
        dealId: "deal-1",
        executedAt: new Date("2026-11-28T08:00:00Z"),
      },
    );
    const res = await getUnica(request(`${BASE}/unica/9`, { token: TOKEN_A }), params("9"));
    expect(res.status).toBe(200);
    const { automacao } = await res.json();
    expect(automacao).toMatchObject({ automationId: id, number: 9, ativa: true, formatoUnica: true });
    expect(automacao.rotas).toHaveLength(2);
    expect(automacao.rotas[0]).toMatchObject({
      chave: "prova",
      tagName: "Prova liberada",
      ligada: true,
      stepId: "s-prova",
      templateName: "link_prova",
      languageCode: "pt_BR",
      channelId: "channel-a",
      ultimoEnvio: { executedAt: "2026-11-27T15:30:00.000Z", dealId: "deal-1", dealNumber: 4521 },
    });
    expect(automacao.rotas[1]).toMatchObject({ chave: "aprovado", ligada: false, ultimoEnvio: null });
  });

  it("id inexistente ou de outra org → 404", async () => {
    const other = String(addUnica({ organizationId: "org-b", number: 3 }).id);
    for (const id of ["nao_existe", other]) {
      const res = await getUnica(request(`${BASE}/unica/${id}`, { token: TOKEN_A }), params(id));
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: "NOT_FOUND" });
    }
  });
});

describe("PUT /unica/:id", () => {
  it("reaproveita ids por chave, mantém ligada, preserva config do mesmo modelo e remove rotas ausentes", async () => {
    const id = String(addUnica().id);
    const res = await putUnica(
      send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, {
        nome: "Régua nova",
        channelId: "channel-a",
        rotas: [
          // `aprovado` não vem: sai com o passo. `prova` sem `ligada`: continua ligada.
          { chave: "prova", tagName: "Prova liberada v2", templateName: "link_prova" },
          { chave: "docs", tagName: "Documentos", templateName: "envio_docs" },
        ],
      }),
      params(id),
    );
    expect(res.status).toBe(200);
    const [calledId, input] = h.updateAutomation.mock.calls[0];
    expect(calledId).toBe(id);
    expect(input).not.toHaveProperty("active");
    expect(input.steps.map((s: Row) => s.id)).toEqual(["s-prova", expect.any(String), "fim"]);
    const novoId = input.steps[1].id;
    expect(novoId).not.toBe("s-aprovado");
    expect(input.steps[0].config).toMatchObject({
      headerMediaUrl: "https://cdn.teste/p.png",
      reguaChave: "prova",
      nextStepId: "fim",
    });
    expect(input.triggerConfig).toEqual({
      reguaUnica: true,
      tagRoutes: [
        { id: "regua-prova", tagName: "Prova liberada v2", nextStepId: "s-prova" },
        { id: "regua-docs", tagName: "Documentos" },
      ],
    });
    const { automacao } = await res.json();
    expect(automacao.ativa).toBe(true);
    expect(automacao.rotas.map((r: Row) => [r.chave, r.ligada])).toEqual([
      ["prova", true],
      ["docs", false],
    ]);
  });

  it("ligada explícita sobrescreve o estado atual", async () => {
    const id = String(addUnica().id);
    await putUnica(
      send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, {
        ...UNICA_BODY,
        rotas: [
          { chave: "prova", tagName: "Prova liberada", templateName: "link_prova", ligada: false },
          { chave: "aprovado", tagName: "Aprovado", templateName: "aviso_aprovado", ligada: true },
        ],
      }),
      params(id),
    );
    const { triggerConfig } = h.updateAutomation.mock.calls[0][1];
    expect(triggerConfig.tagRoutes).toEqual([
      { id: "regua-prova", tagName: "Prova liberada" },
      { id: "regua-aprovado", tagName: "Aprovado", nextStepId: "s-aprovado" },
    ]);
  });

  it("automação fora do formato → 409 FORMATO_NAO_UNICA; com substituirPassos regrava", async () => {
    const id = String(addAutomation().id);
    const res = await putUnica(send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, UNICA_BODY), params(id));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "FORMATO_NAO_UNICA" });
    expect(h.updateAutomation).not.toHaveBeenCalled();

    const ok = await putUnica(
      send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, { ...UNICA_BODY, substituirPassos: true }),
      params(id),
    );
    expect(ok.status).toBe(200);
    const input = h.updateAutomation.mock.calls[0][1];
    expect(input.triggerConfig.reguaUnica).toBe(true);
    expect(input.triggerConfig).not.toHaveProperty("tagName");
    expect((await ok.json()).automacao.formatoUnica).toBe(true);
    expect(automationRow(id)?.active).toBe(false);
  });

  it("PUT sem canal mantém o canal de cada rota; rota nova herda o das outras", async () => {
    const { channelId: _drop, ...semCanal } = UNICA_BODY;
    const id = String(addUnica().id);
    const res = await putUnica(
      send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, {
        ...semCanal,
        rotas: [
          { chave: "prova", tagName: "Prova liberada", templateName: "link_prova" },
          { chave: "docs", tagName: "Documentos", templateName: "envio_docs" },
        ],
      }),
      params(id),
    );
    expect(res.status).toBe(200);
    const { steps } = h.updateAutomation.mock.calls[0][1];
    expect(steps[0].config).toMatchObject({ channelId: "channel-a" });
    expect(steps[1].config).toMatchObject({ channelId: "channel-a" });
  });

  it("ativa + 2 canais + passo sem canal → 400 MISSING_CHANNEL e não grava; desligada passa", async () => {
    addChannel("channel-a2");
    const { channelId: _drop, ...semCanal } = UNICA_BODY;
    const semCanalNosPassos = (row: Row) => {
      for (const st of row.steps as Row[]) delete (st.config as Row).channelId;
      return row;
    };
    const ativa = String(semCanalNosPassos(addUnica()).id);
    const res = await putUnica(send(`${BASE}/unica/${ativa}`, "PUT", { token: TOKEN_A }, semCanal), params(ativa));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP" });
    expect(h.updateAutomation).not.toHaveBeenCalled();

    const off = String(semCanalNosPassos(addUnica({ active: false })).id);
    expect((await putUnica(send(`${BASE}/unica/${off}`, "PUT", { token: TOKEN_A }, semCanal), params(off))).status).toBe(200);
  });

  it("outra organização → 404; corpo inválido → 400", async () => {
    const id = String(addUnica().id);
    expect((await putUnica(send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_B }, UNICA_BODY), params(id))).status).toBe(404);
    expect((await putUnica(send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, { ...UNICA_BODY, rotas: [] }), params(id))).status).toBe(400);
    expect(h.updateAutomation).not.toHaveBeenCalled();
  });
});

describe("POST /unica/:id/rotas/:chave/estado", () => {
  const rotaEstado = (id: string, chave: string, ligada: unknown, token = TOKEN_A) =>
    postRotaEstado(send(`${BASE}/unica/${id}/rotas/${chave}/estado`, "POST", { token }, { ligada }), rotaParams(id, chave));
  const routes = (id: string) => (automationRow(id)?.triggerConfig as { tagRoutes: Row[] }).tagRoutes;

  it("liga uma rota com a automação desligada: ativa a automação, audita e repetir não muda", async () => {
    const id = String(
      addUnica({
        active: false,
        triggerConfig: {
          reguaUnica: true,
          tagRoutes: [
            { id: "regua-prova", tagName: "Prova liberada" },
            { id: "regua-aprovado", tagName: "Aprovado" },
          ],
        },
      }).id,
    );
    const res = await rotaEstado(id, "aprovado", true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      chave: "aprovado",
      ligada: true,
      mudou: true,
      automacaoAtiva: true,
      propagacaoMaxMs: 45_000,
    });
    expect(automationRow(id)?.active).toBe(true);
    expect(routes(id)).toEqual([
      { id: "regua-prova", tagName: "Prova liberada" },
      { id: "regua-aprovado", tagName: "Aprovado", nextStepId: "s-aprovado" },
    ]);
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: "automation",
        entityId: id,
        before: { active: false, rota: { chave: "aprovado", ligada: false } },
        after: { active: true, rota: { chave: "aprovado", ligada: true } },
        metadata: expect.objectContaining({ source: "integration:inscricao-regua", chave: "aprovado" }),
      }),
    );

    const again = await (await rotaEstado(id, "aprovado", true)).json();
    expect(again).toMatchObject({ ligada: true, mudou: false, automacaoAtiva: true });
    expect(h.audit).toHaveBeenCalledTimes(1);
  });

  it("desligar uma rota com outra ligada mantém a automação ativa; a última desativa", async () => {
    const id = String(
      addUnica({
        triggerConfig: {
          reguaUnica: true,
          tagRoutes: [
            { id: "regua-prova", tagName: "Prova liberada", nextStepId: "s-prova" },
            { id: "regua-aprovado", tagName: "Aprovado", nextStepId: "s-aprovado" },
          ],
        },
      }).id,
    );
    const first = await (await rotaEstado(id, "prova", false)).json();
    expect(first).toEqual({ chave: "prova", ligada: false, mudou: true, automacaoAtiva: true, propagacaoMaxMs: 10_000 });
    expect(automationRow(id)?.active).toBe(true);

    const last = await (await rotaEstado(id, "aprovado", false)).json();
    expect(last).toMatchObject({ ligada: false, mudou: true, automacaoAtiva: false });
    expect(automationRow(id)?.active).toBe(false);
    expect(routes(id).every((r) => !("nextStepId" in r))).toBe(true);
  });

  it("ligar sem canal no passo, com 2 canais → 400 MISSING_CHANNEL e nada muda", async () => {
    addChannel("channel-a2");
    const id = String(
      addUnica({
        active: false,
        steps: [
          { id: "s-prova", type: "send_whatsapp_template", config: { templateName: "x", reguaChave: "prova" } },
          { id: "fim", type: "finish", config: {} },
        ],
        triggerConfig: { reguaUnica: true, tagRoutes: [{ id: "regua-prova", tagName: "Prova liberada" }] },
      }).id,
    );
    const res = await rotaEstado(id, "prova", true);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP" });
    expect(automationRow(id)?.active).toBe(false);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("chave desconhecida → 404 ROTA_NAO_ENCONTRADA; fora do formato → 409; outra org → 404; ligada inválida → 400", async () => {
    const id = String(addUnica().id);
    const unknown = await rotaEstado(id, "nao_existe", true);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: "ROTA_NAO_ENCONTRADA" });

    const comum = String(addAutomation().id);
    const fmt = await rotaEstado(comum, "prova", true);
    expect(fmt.status).toBe(409);
    expect(await fmt.json()).toMatchObject({ code: "FORMATO_NAO_UNICA" });

    expect((await rotaEstado(id, "prova", false, TOKEN_B)).status).toBe(404);
    expect((await rotaEstado(id, "prova", "sim")).status).toBe(400);
    expect(automationRow(id)?.active).toBe(true);
  });
});

// ── Régua única · formato condição ──────────────────────────────────────

const COND_BODY = {
  nome: "Régua única · Condição",
  formato: "condicao",
  gatilho: { tagName: "Inscrição iniciada" },
  channelId: "channel-a",
  // Prioridade: etapa mais avançada primeiro.
  rotas: [
    { chave: "aprovado", tagName: "Aprovado", templateName: "aviso_aprovado" },
    { chave: "prova", tagName: "Prova liberada", templateName: "link_prova", ligada: true },
  ],
};

const condOf = (steps: Row[]) => steps.find((st) => st.type === "condition") as { id: string; config: Row };
const branchesOf = (id: string) =>
  ((automationRow(id)?.steps as Row[]).find((st) => st.type === "condition")!.config as { branches: Row[] }).branches;

describe("POST /unica · formato condição", () => {
  it("cria condição → modelos → finish, ramos na ordem das rotas, desligada vira finish", async () => {
    const res = await postUnica(send(`${BASE}/unica`, "POST", { token: TOKEN_A }, COND_BODY));
    expect(res.status).toBe(201);
    const input = h.createAutomation.mock.calls[0][0];
    expect(input.active).toBe(false);
    expect(input.triggerType).toBe("tag_added");
    expect(input.triggerConfig).toEqual({ tagName: "Inscrição iniciada", reguaUnica: true, formato: "condicao" });
    expect(input.triggerConfig).not.toHaveProperty("tagRoutes");
    expect(input.steps.map((st: Row) => st.type)).toEqual([
      "condition",
      "send_whatsapp_template",
      "send_whatsapp_template",
      "finish",
    ]);
    const [cond, aprovado, prova, fim] = input.steps;
    expect(new Set(input.steps.map((st: Row) => st.id)).size).toBe(4);
    expect(cond.config).toEqual({
      branches: [
        {
          id: "regua-aprovado",
          label: "Aprovado",
          rules: [{ field: "deal.tags", op: "has_tag", value: "Aprovado" }],
          nextStepId: fim.id, // desligada segura o ramo
        },
        {
          id: "regua-prova",
          label: "Prova liberada",
          rules: [{ field: "deal.tags", op: "has_tag", value: "Prova liberada" }],
          nextStepId: prova.id,
        },
      ],
      elseStepId: fim.id,
    });
    expect(aprovado.config).toMatchObject({ reguaChave: "aprovado", nextStepId: fim.id, __hasExplicitEdges: true, channelId: "channel-a" });
    expect(fim.config).toMatchObject({ nextStepId: "__none__" });

    const { automacao } = await res.json();
    expect(automacao).toMatchObject({ formato: "condicao", gatilho: { tagName: "Inscrição iniciada" }, formatoUnica: true, ativa: false });
    expect(automacao.rotas.map((r: Row) => [r.chave, r.tagName, r.ligada, r.stepId])).toEqual([
      ["aprovado", "Aprovado", false, aprovado.id],
      ["prova", "Prova liberada", true, prova.id],
    ]);
  });

  it.each([
    [{ ...COND_BODY, gatilho: undefined }, /gatilho/],
    [{ ...COND_BODY, gatilho: { tagName: " " } }, /gatilho\.tagName/],
    [{ ...COND_BODY, gatilho: "x" }, /gatilho/],
    [{ ...COND_BODY, formato: "outro" }, /formato/],
    [{ ...COND_BODY, rotas: [COND_BODY.rotas[0], { ...COND_BODY.rotas[1], chave: "aprovado" }] }, /chave "aprovado" repetida/],
    [{ ...COND_BODY, rotas: [COND_BODY.rotas[0], { ...COND_BODY.rotas[1], tagName: "aprovado" }] }, /tagName "aprovado" repetido/],
  ])("400 para corpo inválido %#", async (body, msg) => {
    const res = await postUnica(send(`${BASE}/unica`, "POST", { token: TOKEN_A }, body));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(msg);
    expect(h.createAutomation).not.toHaveBeenCalled();
  });

  it("sem formato continua criando em tagRoutes (compatibilidade)", async () => {
    const res = await postUnica(send(`${BASE}/unica`, "POST", { token: TOKEN_A }, UNICA_BODY));
    expect(res.status).toBe(201);
    expect((await res.json()).automacao).toMatchObject({ formato: "tagRoutes", gatilho: null });
    expect(h.createAutomation.mock.calls[0][0].steps.map((st: Row) => st.type)).not.toContain("condition");
  });
});

describe("GET /unica/:id · formato condição", () => {
  it("resume formato, gatilho e rotas na ordem dos ramos", async () => {
    const id = String(addUnicaCondicao().id);
    const res = await getUnica(request(`${BASE}/unica/11`, { token: TOKEN_A }), params("11"));
    expect(res.status).toBe(200);
    const { automacao } = await res.json();
    expect(automacao).toMatchObject({ automationId: id, formato: "condicao", gatilho: { tagName: "Inscrição iniciada" }, ativa: true });
    expect(automacao.rotas.map((r: Row) => [r.chave, r.tagName, r.ligada, r.stepId])).toEqual([
      ["aprovado", "Aprovado", false, "s-aprovado"],
      ["prova", "Prova liberada", true, "s-prova"],
    ]);
    expect(automacao.rotas[1]).toMatchObject({ templateName: "link_prova", channelId: "channel-a" });
  });
});

describe("PUT /unica/:id · converte tagRoutes → condição", () => {
  it("mantém ids dos modelos e o estado de cada rota, sem substituirPassos, e não muda active", async () => {
    const id = String(addUnica().id); // prova ligada, aprovado desligada
    const res = await putUnica(
      send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, {
        nome: "Régua única",
        formato: "condicao",
        gatilho: { tagName: "Inscrição iniciada" },
        channelId: "channel-a",
        rotas: [
          { chave: "aprovado", tagName: "Aprovado", templateName: "aviso_aprovado" },
          { chave: "prova", tagName: "Prova liberada", templateName: "link_prova" },
        ],
      }),
      params(id),
    );
    expect(res.status).toBe(200);
    const input = h.updateAutomation.mock.calls[0][1];
    expect(input).not.toHaveProperty("active");
    expect(input.triggerConfig).toEqual({ tagName: "Inscrição iniciada", reguaUnica: true, formato: "condicao" });
    expect(input.steps.map((st: Row) => st.type)).toEqual(["condition", "send_whatsapp_template", "send_whatsapp_template", "finish"]);
    expect(input.steps.slice(1).map((st: Row) => st.id)).toEqual(["s-aprovado", "s-prova", "fim"]);
    expect(input.steps[2].config).toMatchObject({ headerMediaUrl: "https://cdn.teste/p.png" });
    expect(condOf(input.steps).config).toMatchObject({
      branches: [
        { id: "regua-aprovado", nextStepId: "fim" }, // estava desligada
        { id: "regua-prova", nextStepId: "s-prova" }, // estava ligada
      ],
      elseStepId: "fim",
    });
    const { automacao } = await res.json();
    expect(automacao).toMatchObject({ formato: "condicao", ativa: true });
    expect(automacao.rotas.map((r: Row) => [r.chave, r.ligada])).toEqual([["aprovado", false], ["prova", true]]);
  });

  it("PUT repetido na condição reaproveita o id da Condição e mantém o estado", async () => {
    const id = String(addUnicaCondicao().id);
    const res = await putUnica(
      send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, {
        ...COND_BODY,
        rotas: COND_BODY.rotas.map(({ ligada: _l, ...r }) => r),
      }),
      params(id),
    );
    expect(res.status).toBe(200);
    const input = h.updateAutomation.mock.calls[0][1];
    expect(input.steps.map((st: Row) => st.id)).toEqual(["s-cond", "s-aprovado", "s-prova", "fim"]);
    const { automacao } = await res.json();
    expect(automacao.rotas.map((r: Row) => [r.chave, r.ligada])).toEqual([["aprovado", false], ["prova", true]]);
  });

  it("formato condicao sem gatilho → 400 e nada grava", async () => {
    const id = String(addUnica().id);
    const res = await putUnica(send(`${BASE}/unica/${id}`, "PUT", { token: TOKEN_A }, { ...COND_BODY, gatilho: undefined }), params(id));
    expect(res.status).toBe(400);
    expect(h.updateAutomation).not.toHaveBeenCalled();
  });
});

describe("POST /unica/:id/rotas/:chave/estado · formato condição", () => {
  const rotaEstado = (id: string, chave: string, ligada: unknown) =>
    postRotaEstado(send(`${BASE}/unica/${id}/rotas/${chave}/estado`, "POST", { token: TOKEN_A }, { ligada }), rotaParams(id, chave));

  it("liga: ramo aponta para o modelo, ativa a automação e audita; repetir não muda", async () => {
    const id = String(addUnicaCondicao({ active: false }).id);
    // volta os dois ramos para desligados (→ finish)
    for (const b of branchesOf(id)) b.nextStepId = "fim";
    const res = await rotaEstado(id, "aprovado", true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ chave: "aprovado", ligada: true, mudou: true, automacaoAtiva: true, propagacaoMaxMs: 45_000 });
    expect(automationRow(id)?.active).toBe(true);
    expect(branchesOf(id).map((b) => [b.id, b.nextStepId])).toEqual([
      ["regua-aprovado", "s-aprovado"],
      ["regua-prova", "fim"],
    ]);
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        before: { active: false, rota: { chave: "aprovado", ligada: false } },
        after: { active: true, rota: { chave: "aprovado", ligada: true } },
      }),
    );
    const again = await (await rotaEstado(id, "aprovado", true)).json();
    expect(again).toMatchObject({ ligada: true, mudou: false });
    expect(h.audit).toHaveBeenCalledTimes(1);
  });

  it("desliga: ramo volta para o finish (segura a prioridade); a última desativa a automação", async () => {
    const id = String(addUnicaCondicao().id); // só prova ligada
    const ligaAprov = await (await rotaEstado(id, "aprovado", true)).json();
    expect(ligaAprov).toMatchObject({ mudou: true, automacaoAtiva: true });

    const first = await (await rotaEstado(id, "prova", false)).json();
    expect(first).toMatchObject({ ligada: false, mudou: true, automacaoAtiva: true, propagacaoMaxMs: 10_000 });
    expect(branchesOf(id).map((b) => [b.id, b.nextStepId])).toEqual([
      ["regua-aprovado", "s-aprovado"],
      ["regua-prova", "fim"],
    ]);

    const last = await (await rotaEstado(id, "aprovado", false)).json();
    expect(last).toMatchObject({ ligada: false, mudou: true, automacaoAtiva: false });
    expect(automationRow(id)?.active).toBe(false);
    expect(branchesOf(id).every((b) => b.nextStepId === "fim")).toBe(true);
    // O gatilho e os ramos (ordem, regra) ficam intactos.
    expect(automationRow(id)?.triggerConfig).toEqual({ tagName: "Inscrição iniciada", reguaUnica: true, formato: "condicao" });
    expect(branchesOf(id)[0]).toMatchObject({ rules: [{ field: "deal.tags", op: "has_tag", value: "Aprovado" }] });
  });

  it("chave desconhecida → 404 ROTA_NAO_ENCONTRADA", async () => {
    const id = String(addUnicaCondicao().id);
    const res = await rotaEstado(id, "nao_existe", true);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "ROTA_NAO_ENCONTRADA" });
  });
});
