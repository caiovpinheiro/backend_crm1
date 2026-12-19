/**
 * Histórico de mudanças das automações, pelas rotas reais e pelos serviços
 * reais. Só banco, sessão e RBAC são de mentira: o banco em memória filtra a
 * automação pela organização do contexto, como a extensão do Prisma; `AuditLog`
 * e `User` ficam SEM filtro automático, como em produção.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;

const h = vi.hoisted(() => ({
  automations: [] as Row[],
  steps: [] as Row[],
  audit: [] as Row[],
  versions: [] as Row[],
  versionsFail: false,
  users: [] as Row[],
  seq: 0,
  auditFails: false,
  user: {} as Row,
  actor: undefined as Row | undefined,
  permissions: new Set<string>(),
}));

vi.mock("@/lib/prisma", async () => {
  const { getRequestContext } = await import("@/lib/request-context");
  const org = () => getRequestContext()!.organizationId;
  const stepsOf = (id: string) =>
    h.steps.filter((s) => s.automationId === id).sort((a, b) => a.position - b.position);
  const full = (a: Row) => structuredClone({ ...a, steps: stepsOf(a.id) });
  const find = (where: Row) =>
    h.automations.find(
      (a) =>
        a.organizationId === org() &&
        (where.organizationId === undefined || a.organizationId === where.organizationId) &&
        (where.id === undefined || a.id === where.id) &&
        (where.number === undefined || a.number === where.number),
    );
  const addSteps = (automationId: string, rows: Row[]) =>
    rows.forEach((s) => h.steps.push({ id: s.id ?? `st${++h.seq}`, ...structuredClone(s), automationId }));
  const matches = (r: Row, where: Row) => Object.entries(where).every(([k, v]) => r[k] === v);
  const db: Row = {
    automation: {
      create: async ({ data }: Row) => {
        const { steps, ...rest } = data;
        const a = { id: `auto${++h.seq}`, number: h.automations.length + 1, ...rest };
        h.automations.push(a);
        addSteps(a.id, steps.create);
        return full(a);
      },
      findUnique: async ({ where }: Row) => (find(where) ? full(find(where)!) : null),
      findFirst: async ({ where }: Row) => (find(where) ? full(find(where)!) : null),
      update: async ({ where, data }: Row) => full(Object.assign(find(where)!, data)),
      delete: async ({ where }: Row) => {
        const a = find(where)!;
        const out = full(a);
        h.automations = h.automations.filter((x) => x !== a);
        h.steps = h.steps.filter((s) => s.automationId !== a.id);
        return out;
      },
    },
    automationStep: {
      deleteMany: async ({ where }: Row) => {
        h.steps = h.steps.filter((s) => s.automationId !== where.automationId);
      },
      findMany: async () => [],
      createMany: async ({ data }: Row) => data.forEach((s: Row) => addSteps(s.automationId, [s])),
    },
    automationVersion: {
      findFirst: async ({ where }: Row) =>
        structuredClone(
          h.versions
            .filter((v) => v.organizationId === org() && matches(v, where))
            .sort((a, b) => b.versionNumber - a.versionNumber)[0] ?? null,
        ),
      findMany: async ({ where, skip, take }: Row) =>
        h.versions
          .filter((v) => v.organizationId === org() && matches(v, where))
          .sort((a, b) => b.versionNumber - a.versionNumber)
          .slice(skip, skip + take),
      count: async ({ where }: Row) =>
        h.versions.filter((v) => v.organizationId === org() && matches(v, where)).length,
      create: async ({ data }: Row) => {
        if (h.versionsFail) throw new Error('relation "automation_versions" does not exist');
        h.versions.push({
          id: `v${h.versions.length + 1}`,
          createdById: null,
          actorType: null,
          actorLabel: null,
          createdAt: new Date(Date.UTC(2026, 11, 18, 12, h.versions.length)),
          ...structuredClone(data),
        });
      },
    },
    channel: { count: async () => 1 },
    auditLog: {
      findMany: async ({ where, skip, take }: Row) =>
        h.audit.filter((r) => matches(r, where)).reverse().slice(skip, skip + take),
      count: async ({ where }: Row) => h.audit.filter((r) => matches(r, where)).length,
    },
    user: {
      findMany: async ({ where }: Row) =>
        h.users.filter((u) => u.organizationId === where.organizationId && where.id.in.includes(u.id)),
    },
    $transaction: async (fn: (tx: Row) => unknown) => fn(db),
  };
  return { prisma: db };
});

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    auditLog: {
      create: async ({ data }: Row) => {
        if (h.auditFails) throw new Error("audit_logs fora do ar");
        h.audit.push({
          id: `log${h.audit.length + 1}`,
          createdAt: new Date(Date.UTC(2026, 11, 18, 12, h.audit.length)),
          ...structuredClone(data),
        });
      },
    },
  },
}));

vi.mock("@/lib/auth-helpers", async () => {
  const { runWithContext } = await import("@/lib/request-context");
  return {
    withOrgContext: async (fn: (s: Row) => unknown) =>
      runWithContext(
        {
          organizationId: h.user.organizationId,
          userId: h.user.id,
          isSuperAdmin: false,
          actor: (h.actor ?? { type: "HUMAN", label: h.user.name }) as never,
        },
        () => fn({ user: h.user }) as never,
      ),
  };
});

vi.mock("@/lib/authz", () => ({
  requirePermission: async (_u: unknown, key: string) =>
    h.permissions.has(key)
      ? null
      : new Response(JSON.stringify({ message: "Sem permissão", required: key }), { status: 403 }),
}));

import { POST as CREATE } from "../route";
import { DELETE, PUT } from "../[id]/route";
import { GET as HISTORY } from "../[id]/history/route";
import { POST as TOGGLE } from "../[id]/toggle/route";
import { GET as VERSIONS } from "../[id]/versions/route";
import { GET as VERSION } from "../[id]/versions/[version]/route";
import { POST as IMPORT } from "../import-kommo/route";

const ANA = { id: "u-ana", name: "Ana", organizationId: "org-a" };
const BIA = { id: "u-bia", name: "Bia", organizationId: "org-b" };
const ALL = ["view", "create", "edit", "publish", "delete"].map((a) => `automation:${a}`);

const req = (method: string, body?: unknown, qs = "") =>
  new Request(`http://localhost/api/automations${qs}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const history = async (id: string, qs = "") => {
  const res = (await HISTORY(req("GET", undefined, qs), ctx(id))) as Response;
  return { status: res.status, body: await res.json() };
};

const versions = async (id: string, qs = "") => {
  const res = (await VERSIONS(req("GET", undefined, qs), ctx(id))) as Response;
  return { status: res.status, body: await res.json() };
};
const version = async (id: string, n: number | string) => {
  const res = (await VERSION(req("GET"), {
    params: Promise.resolve({ id, version: String(n) }),
  })) as Response;
  return { status: res.status, body: await res.json() };
};

async function create(over: Row = {}) {
  const res = (await CREATE(
    req("POST", {
      name: "Boas-vindas",
      triggerType: "message_received",
      triggerConfig: {},
      steps: [
        { id: "s1", type: "send_whatsapp_message", config: { content: "Olá", nextStepId: "s2" } },
        { id: "s2", type: "finish", config: {} },
      ],
      ...over,
    }),
  )) as Response;
  expect(res.status).toBe(201);
  return (await res.json()) as Row;
}

beforeEach(() => {
  h.automations = [];
  h.steps = [];
  h.audit = [];
  h.versions = [];
  h.versionsFail = false;
  h.users = [ANA, BIA];
  h.auditFails = false;
  h.user = ANA;
  h.actor = undefined;
  h.permissions = new Set(ALL);
});

describe("registro", () => {
  it("criar, editar, ligar, desligar e excluir ficam com autor, data e resumo", async () => {
    const a = await create();
    await PUT(
      req("PUT", {
        name: "Recepção",
        steps: [
          { id: "s1", type: "send_whatsapp_message", config: { content: "Oi", nextStepId: "s2" } },
          { id: "s2", type: "finish", config: {} },
        ],
      }),
      ctx(a.id),
    );
    await TOGGLE(req("POST"), ctx(a.id));
    await PUT(req("PUT", { active: false }), ctx(a.id));
    expect((await DELETE(req("DELETE"), ctx(a.id)) as Response).status).toBe(200);

    const { status, body } = await history(a.id);
    expect(status).toBe(200);
    expect(body.total).toBe(5);
    expect(body.items.map((i: Row) => [i.action, i.summary])).toEqual([
      ["delete", "Excluiu a automação “Recepção”"],
      ["deactivate", "Desligou a automação"],
      ["activate", "Ligou a automação"],
      ["update", "Renomeou de “Boas-vindas” para “Recepção” e mais 1 alteração"],
      ["create", "Criou a automação com 2 passos"],
    ]);
    expect(body.items[0].actor).toEqual({ type: "HUMAN", id: "u-ana", name: "Ana" });
    expect(body.items[0].createdAt).toBe("2026-12-18T12:04:00.000Z");
    expect(body.items[3].changes[1]).toEqual({
      kind: "step_changed",
      text: "Alterou o passo 1 (Mensagem WhatsApp): texto",
    });
  });

  it("importar gera um registro só, com a origem", async () => {
    const res = (await IMPORT(
      req("POST", {
        name: "Importada",
        triggerType: "message_received",
        steps: [
          { id: "a", type: "send_whatsapp_message", config: { content: "x", nextStepId: "b" } },
          { id: "b", type: "finish", config: {} },
        ],
      }),
    )) as Response;
    const { automationId } = await res.json();
    const { body } = await history(automationId);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      action: "import",
      summary: "Importou a automação com 2 passos",
      source: "import:native",
    });
  });

  it("salvar sem mudar nada não gera registro", async () => {
    const a = await create();
    await PUT(req("PUT", { name: a.name, steps: a.steps }), ctx(a.id));
    expect(h.audit).toHaveLength(1);
  });

  it("não guarda texto de mensagem, telefone, URL nem token", async () => {
    const a = await create({
      steps: [{ id: "s1", type: "webhook", config: { url: "https://x.example/?token=abc123" } }],
    });
    await PUT(
      req("PUT", {
        steps: [
          { id: "s1", type: "webhook", config: { url: "https://y.example", headers: { "X-Key": "k-999" } } },
          { id: "s2", type: "send_whatsapp_message", config: { content: "Ligue 11 98888-7777" } },
        ],
      }),
      ctx(a.id),
    );
    await DELETE(req("DELETE"), ctx(a.id));
    expect(h.audit).toHaveLength(3);
    const stored = JSON.stringify(h.audit);
    for (const leak of ["abc123", "example", "k-999", "98888", "Ligue"]) expect(stored).not.toContain(leak);
  });

  it("falha ao gravar o registro não impede nem desfaz a ação", async () => {
    h.auditFails = true;
    const a = await create();
    expect((await PUT(req("PUT", { name: "Nova" }), ctx(a.id)) as Response).status).toBe(200);
    expect((await TOGGLE(req("POST"), ctx(a.id)) as Response).status).toBe(200);
    expect(h.automations[0]).toMatchObject({ name: "Nova", active: true });
    expect((await DELETE(req("DELETE"), ctx(a.id)) as Response).status).toBe(200);
    expect(h.automations).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
  });

  it("mudança por integração mostra o nome do token, sem a referência dele", async () => {
    h.actor = { type: "INTEGRATION", label: "n8n_comercial", ref: "hash-do-token" };
    const a = await create();
    expect(JSON.stringify(h.audit)).not.toContain("hash-do-token");
    const { body } = await history(a.id);
    expect(body.items[0].actor).toEqual({ type: "INTEGRATION", id: null, name: "n8n_comercial" });
  });

  it("lê os registros que a régua já gravava", async () => {
    const a = await create();
    h.audit.push({
      id: "regua1",
      createdAt: new Date(),
      organizationId: "org-a",
      actorId: "u-ana",
      entity: "automation",
      entityId: a.id,
      action: "update",
      before: { active: false, rota: { chave: "aprovado", ligada: false } },
      after: { active: true, rota: { chave: "aprovado", ligada: true } },
      metadata: { field: "reguaRota", source: "integration:inscricao-regua", actorType: "INTEGRATION", actorLabel: "Inscrição" },
    });
    const { body } = await history(a.id);
    expect(body.items[0]).toMatchObject({
      action: "update",
      summary: "Ligou o caminho “aprovado” da régua e mais 1 alteração",
      actor: { name: "Inscrição" },
      source: "integration:inscricao-regua",
    });
  });

  it("quem saiu da equipe aparece com o nome da época; quem foi renomeado, com o atual", async () => {
    const a = await create();
    h.users = [{ ...ANA, name: "Ana Souza" }];
    expect((await history(a.id)).body.items[0].actor.name).toBe("Ana Souza");
    h.users = [];
    expect((await history(a.id)).body.items[0].actor.name).toBe("Ana");
  });
});

describe("leitura", () => {
  it("exige automation:view", async () => {
    const a = await create();
    h.permissions = new Set(["automation:create", "automation:edit", "automation:delete"]);
    const { status, body } = await history(a.id);
    expect(status).toBe(403);
    expect(body.required).toBe("automation:view");
  });

  it("outra organização não lê o histórico, nem de automação excluída", async () => {
    const a = await create();
    h.user = BIA;
    expect((await history(a.id)).status).toBe(404);
    h.user = ANA;
    await DELETE(req("DELETE"), ctx(a.id));
    expect((await history(a.id)).body.total).toBe(2);
    h.user = BIA;
    expect((await history(a.id)).status).toBe(404);
  });

  it("registro de outra organização com o mesmo id não aparece", async () => {
    const a = await create();
    h.audit.push({ ...h.audit[0], id: "intruso", organizationId: "org-b", actorId: "u-bia" });
    const { body } = await history(a.id);
    expect(body.items.map((i: Row) => i.id)).toEqual(["log1"]);
  });

  it("aceita o número da automação, pagina e limita a página", async () => {
    const a = await create();
    for (let i = 0; i < 4; i++) await TOGGLE(req("POST"), ctx(a.id));
    const p2 = await history(String(a.number), "?page=2&perPage=2");
    expect(p2.body).toMatchObject({ total: 5, page: 2, perPage: 2 });
    expect(p2.body.items.map((i: Row) => i.id)).toEqual(["log3", "log2"]);
    expect((await history(a.id, "?page=0&perPage=999")).body).toMatchObject({ page: 1, perPage: 100 });
    expect((await history("inexistente")).status).toBe(404);
  });
});

describe("versões", () => {
  const STEPS = (content: string) => [
    { id: "s1", type: "send_whatsapp_message", config: { content, nextStepId: "s2" } },
    { id: "s2", type: "finish", config: {} },
  ];

  it("cada salvamento de conteúdo guarda uma versão; ligar, desligar e salvar igual, não", async () => {
    const a = await create();
    await PUT(req("PUT", { steps: STEPS("Oi") }), ctx(a.id));
    await TOGGLE(req("POST"), ctx(a.id));
    await PUT(req("PUT", { active: false }), ctx(a.id));
    await PUT(req("PUT", { steps: STEPS("Oi") }), ctx(a.id));

    const { body } = await versions(a.id);
    expect(body).toMatchObject({ total: 2, page: 1, perPage: 20 });
    expect(body.items.map((v: Row) => [v.versionNumber, v.isCurrent, v.stepCount])).toEqual([
      [2, true, 2],
      [1, false, 2],
    ]);
    expect(body.items[0].actor).toEqual({ type: "HUMAN", id: "u-ana", name: "Ana" });
    expect(body.items[0]).not.toHaveProperty("config");

    const v1 = await version(a.id, 1);
    expect(v1.body.config).toEqual({
      name: "Boas-vindas",
      description: null,
      triggerType: "message_received",
      triggerConfig: {},
      allowManualRun: false,
      keepRunningOnAgentReply: false,
      steps: STEPS("Olá"),
    });

    const hist = (await history(a.id)).body.items;
    expect(hist.map((i: Row) => [i.action, i.versionNumber])).toEqual([
      ["deactivate", null],
      ["activate", null],
      ["update", 2],
      ["create", 1],
    ]);
  });

  it("automação antiga, sem versões, guarda primeiro o conteúdo de antes", async () => {
    const a = await create();
    h.versions = [];
    await PUT(req("PUT", { name: "Nova" }), ctx(a.id));
    const { body } = await versions(a.id);
    expect(body.items.map((v: Row) => [v.versionNumber, v.name, v.source, v.actor?.name ?? null])).toEqual([
      [2, "Nova", "app", "Ana"],
      [1, "Boas-vindas", "initial", null],
    ]);
  });

  it("importação guarda uma versão só, já com as ligações certas", async () => {
    const res = (await IMPORT(
      req("POST", { name: "Importada", triggerType: "message_received", steps: STEPS("x") }),
    )) as Response;
    const { automationId } = await res.json();
    const { body } = await versions(automationId);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].source).toBe("import:native");
    const { steps } = (await version(automationId, 1)).body.config;
    expect(steps[0].config.nextStepId).toBe(steps[1].id);
  });

  it("importação aponta as três saídas do Aguardar documento para os passos criados", async () => {
    const res = (await IMPORT(
      req("POST", {
        name: "Importada",
        triggerType: "message_received",
        steps: [
          {
            id: "doc",
            type: "wait_for_document",
            config: { documentGotoStepId: "d", textGotoStepId: "t", timeoutGotoStepId: "o" },
          },
          { id: "d", type: "finish", config: {} },
          { id: "t", type: "finish", config: {} },
          { id: "o", type: "finish", config: {} },
        ],
      }),
    )) as Response;
    const { automationId } = await res.json();
    const [doc, received, text, timeout] = (await version(automationId, 1)).body.config.steps;
    expect(doc.config).toEqual({
      documentGotoStepId: received.id,
      textGotoStepId: text.id,
      timeoutGotoStepId: timeout.id,
    });
  });

  it("falha ao guardar a versão não impede o salvamento nem o histórico", async () => {
    h.versionsFail = true;
    const a = await create();
    expect((await PUT(req("PUT", { name: "Nova" }), ctx(a.id)) as Response).status).toBe(200);
    expect(h.automations[0].name).toBe("Nova");
    expect((await history(a.id)).body.total).toBe(2);
    expect((await versions(a.id)).body.total).toBe(0);
  });

  it("exige automation:view e não mostra versões de outra organização", async () => {
    const a = await create();
    h.user = BIA;
    expect((await versions(a.id)).status).toBe(404);
    expect((await version(a.id, 1)).status).toBe(404);
    h.user = ANA;
    expect((await version(String(a.number), 1)).status).toBe(200);
    for (const bad of [2, 0, "abc", "99999999999"]) expect((await version(a.id, bad)).status).toBe(404);
    h.permissions = new Set(["automation:edit"]);
    expect((await versions(a.id)).status).toBe(403);
    expect((await version(a.id, 1)).status).toBe(403);
  });
});

describe("importação aponta as ligações para os passos criados", () => {
  const importSteps = async (body: Row) => {
    const res = (await IMPORT(req("POST", body))) as Response;
    expect(res.status).toBe(201);
    const { automationId } = await res.json();
    return (await version(automationId, 1)).body.config.steps as Row[];
  };

  /** `to(n)` = id do n-ésimo destino: o do arquivo na entrada, o do passo criado na saída. */
  it.each<[string, string, (to: (n: number) => string) => Row]>([
    ["condição", "condition", (to) => ({
      branches: [
        { id: "b1", label: "A", rules: [], nextStepId: to(0) },
        { id: "b2", label: "B", rules: [], nextStepId: to(1) },
      ],
      elseStepId: to(2),
    })],
    ["horário de atendimento", "business_hours", (to) => ({ nextStepId: to(0), elseStepId: to(1) })],
    ["status do agente", "check_agent_status", (to) => ({ nextStepId: to(0), elseStepId: to(1) })],
    ["lista do WhatsApp", "send_whatsapp_list", (to) => ({
      rows: [{ title: "Um", gotoStepId: to(0) }, { title: "Dois", gotoStepId: to(1) }],
      elseGotoStepId: to(2),
    })],
    ["protocolo de encerramento", "closing_protocol", (to) => ({
      encerrarStepId: to(0),
      devolverStepId: to(1),
      receivedGotoStepId: to(2),
    })],
    ["botões", "question", (to) => ({
      buttons: [{ text: "Sim", gotoStepId: to(0) }, { text: "Fim", gotoStepId: "__none__" }],
      elseGotoStepId: to(1),
      timeoutGotoStepId: to(2),
    })],
  ])("%s", async (_nome, type, config) => {
    const [step, ...targets] = await importSteps({
      name: "Importada",
      triggerType: "message_received",
      steps: [
        { id: "origem", type, config: config((n) => `arquivo${n}`) },
        ...[0, 1, 2].map((n) => ({ id: `arquivo${n}`, type: "finish", config: {} })),
      ],
    });
    expect(step.config).toEqual(config((n) => targets[n].id));
  });

  it("bot do Kommo mantém os campos próprios dele ligados", async () => {
    const goto = (step: number) => ({ handler: "goto", params: { type: "question", step } });
    const when = (term2: string, step: number) => ({
      handler: "conditions",
      params: { conditions: [{ term1: "{{message_text}}", term2, operation: "=" }], result: [goto(step)] },
    });
    const [message, condition, wait, finish] = await importSteps({
      model: {
        name: "Bot",
        text: {
          0: { block_uuid: "a", question: [{ handler: "send_message", params: { text: "Oi" } }, goto(1)] },
          1: { block_uuid: "b", question: [when("1", 2), when("2", 3), goto(3)] },
          2: {
            block_uuid: "c",
            question: [{
              handler: "waits",
              params: {
                conditions: [
                  { event: { source: "message" }, action: { step: 0 } },
                  { event: { source: "timer", delay: 60 }, action: { step: 3 } },
                ],
              },
            }],
          },
          3: { block_uuid: "d", finish: [] },
        },
      },
    });
    expect(message.config._nextStepId).toBe(condition.id);
    expect(condition.config).toMatchObject({
      _trueGotoStepId: wait.id,
      _falseGotoStepId: finish.id,
      _branches: [{ gotoStepId: wait.id }, { gotoStepId: finish.id }],
    });
    expect(wait.config).toMatchObject({
      _answeredGotoStepId: message.id,
      elseGotoStepId: message.id,
      timeoutGotoStepId: finish.id,
    });
  });
});

describe("ligar e desligar exige também automation:publish", () => {
  const semPublicar = () => {
    h.permissions = new Set(ALL.filter((k) => k !== "automation:publish"));
  };
  const recusado = async (res: Response) => {
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ required: "automation:publish" });
  };

  it("quem só edita não liga nem desliga, pelo botão ou salvando", async () => {
    const on = await create({ active: true });
    const off = await create();
    semPublicar();
    for (const a of [on, off]) {
      await recusado((await TOGGLE(req("POST"), ctx(a.id))) as Response);
      await recusado((await PUT(req("PUT", { name: "Outro", active: !a.active }), ctx(a.id))) as Response);
    }
    expect(h.automations.map((a) => [a.name, a.active])).toEqual([
      ["Boas-vindas", true],
      ["Boas-vindas", false],
    ]);
    expect(h.audit).toHaveLength(2);
  });

  it("quem só edita continua salvando, mesmo mandando `active` igual ao atual", async () => {
    const a = await create({ active: true });
    semPublicar();
    const res = (await PUT(req("PUT", { name: "Nova", active: true }), ctx(a.id))) as Response;
    expect(res.status).toBe(200);
    expect(h.automations[0]).toMatchObject({ name: "Nova", active: true });
  });

  it("quem só cria cria desligada, não ligada", async () => {
    semPublicar();
    const body = { name: "X", triggerType: "message_received", triggerConfig: {}, active: true };
    await recusado((await CREATE(req("POST", body))) as Response);
    expect(h.automations).toHaveLength(0);
    expect((await create({ active: false })).active).toBe(false);
  });

  it("só `automation:publish`, sem editar, não passa a ligar", async () => {
    const a = await create();
    h.permissions = new Set(["automation:publish"]);
    const res = (await TOGGLE(req("POST"), ctx(a.id))) as Response;
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ required: "automation:edit" });
  });
});
