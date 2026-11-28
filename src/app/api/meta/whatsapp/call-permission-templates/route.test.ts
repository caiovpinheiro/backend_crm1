/**
 * A lista de templates de permissão de ligação vem da WABA do canal da
 * conversa. Antes vinha sempre do último canal Cloud API conectado da org:
 * na DNA Work (Candidaturas × Empresas) a lista saía vazia.
 */
import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  resolveArgs: [] as unknown[],
  access: null as
    | { response: unknown; conversation?: undefined }
    | { response?: undefined; conversation: { channelId: string | null } }
    | null,
  templates: [] as unknown[],
  /** Páginas da Graph (quando definido, substitui `templates`). */
  pages: null as null | Array<{ data: unknown[]; paging?: unknown }>,
  calls: [] as Array<{ limit?: number; after?: string }>,
}));

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: async (cb: (s: unknown) => unknown) =>
    cb({ user: { id: "u1", role: "AGENT", organizationId: "org_1", isSuperAdmin: false } }),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { findFirst: vi.fn() } } }));
vi.mock("@/lib/conversation-access", () => ({
  CONVERSATION_ACCESS_SELECT: {},
  requireConversationAccessAndLoad: vi.fn(async () => h.access),
}));
vi.mock("@/lib/meta-whatsapp/resolve-templates-client", () => ({
  resolveMetaTemplatesClient: vi.fn(async (args: unknown) => {
    h.resolveArgs.push(args);
    return {
      ok: true,
      channelId: "ch",
      client: {
        listMessageTemplates: async (opts: { limit?: number; after?: string }) => {
          h.calls.push(opts);
          if (!h.pages) return { data: h.templates };
          const i = opts.after ? Number(opts.after) : 0;
          return h.pages[i];
        },
      },
    };
  }),
}));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { GET } from "./route";

const req = (qs = "") =>
  new Request(`http://localhost/api/meta/whatsapp/call-permission-templates${qs}`);

beforeEach(() => {
  h.resolveArgs = [];
  h.access = null;
  h.pages = null;
  h.calls = [];
  h.templates = [
    { name: "ligacao1", status: "APPROVED", sub_category: "CALL_PERMISSIONS_REQUEST", language: "pt_BR", components: [] },
    { name: "boas_vindas", status: "APPROVED", sub_category: "CUSTOM", language: "pt_BR", components: [] },
  ];
});

describe("GET call-permission-templates", () => {
  it("com conversationId, usa o canal da conversa", async () => {
    h.access = { conversation: { channelId: "ch_candidaturas" } };
    const res = await GET(req("?conversationId=conv_1"));
    expect(res.status).toBe(200);
    expect(h.resolveArgs[0]).toMatchObject({ channelId: "ch_candidaturas" });
    const body = (await res.json()) as { items: { name: string }[] };
    expect(body.items.map((i) => i.name)).toEqual(["ligacao1"]);
  });

  it("sem acesso à conversa, devolve a resposta de acesso e não consulta a Meta", async () => {
    h.access = { response: NextResponse.json({ message: "x" }, { status: 404 }) };
    const res = await GET(req("?conversationId=conv_x"));
    expect(res.status).toBe(404);
    expect(h.resolveArgs).toHaveLength(0);
  });

  it("com channelId, usa esse canal", async () => {
    await GET(req("?channelId=ch_empresas"));
    expect(h.resolveArgs[0]).toMatchObject({ channelId: "ch_empresas" });
  });

  it("sem parâmetro, mantém o comportamento antigo (canal padrão da org)", async () => {
    await GET(req());
    expect(h.resolveArgs[0]).toMatchObject({ channelId: null });
  });

  it("acha o template pelo componente CALL_PERMISSION_REQUEST mesmo sem subcategoria", async () => {
    h.templates = [
      {
        name: "ligacao1",
        status: "APPROVED",
        category: "MARKETING",
        language: "pt_BR",
        components: [
          { type: "BODY", text: "Aceite a ligação abaixo para conseguirmos te ligar!" },
          { type: "CALL_PERMISSION_REQUEST" },
        ],
      },
      { name: "promo", status: "APPROVED", category: "MARKETING", components: [{ type: "BODY", text: "x" }] },
      { name: "ligacao_pendente", status: "PENDING", components: [{ type: "call_permission_request" }] },
    ];
    const body = (await (await GET(req())).json()) as { items: { name: string; bodyText: string }[] };
    expect(body.items.map((i) => i.name)).toEqual(["ligacao1"]);
  });

  it("lê todas as páginas da WABA (antes parava nos 200 primeiros)", async () => {
    const filler = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `t${i}`, status: "APPROVED", components: [] }));
    h.pages = [
      { data: filler(500), paging: { cursors: { after: "1" }, next: "https://graph/next" } },
      {
        data: [{ name: "ligacao1", status: "APPROVED", components: [{ type: "CALL_PERMISSION_REQUEST" }] }],
        paging: { cursors: { after: "2" } },
      },
    ];
    const body = (await (await GET(req())).json()) as { items: { name: string }[] };
    expect(body.items.map((i) => i.name)).toEqual(["ligacao1"]);
    expect(h.calls).toEqual([
      { limit: 500, after: undefined },
      { limit: 500, after: "1" },
    ]);
  });
});
