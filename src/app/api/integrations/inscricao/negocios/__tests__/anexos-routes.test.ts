/**
 * Rotas `/api/integrations/inscricao/negocios/:dealId/anexos*`:
 *   - só Bearer (sem token 401, sessão 401), permissões `deal:view` + `conversation:view`;
 *   - negócio de outra org 404; CUID ou número público;
 *   - só mensagem recebida, com mídia de MIME permitido, na janela de dias;
 *   - mais novo primeiro, com `limite`;
 *   - download: bytes + Content-Type, mensagem de outro contato / enviada / MIME
 *     proibido / inexistente 404, arquivo acima de 15 MB 413, AuditLog sem dado pessoal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  audit: vi.fn(async () => undefined),
  files: new Map<string, Buffer>(),
  sizes: new Map<string, number>(),
}));

vi.mock("@/lib/prisma", async () => (await import("@/app/api/integrations/__tests__/harness")).prismaModule);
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
vi.mock("@/lib/storage/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/local")>()),
  statStoredFile: async (org: string, bucket: string, name: string) => {
    const key = `${org}/${bucket}/${name}`;
    const size = h.sizes.get(key) ?? h.files.get(key)?.length;
    return size === undefined ? null : { size };
  },
  readStoredFile: async (org: string, bucket: string, name: string) => {
    const buffer = h.files.get(`${org}/${bucket}/${name}`);
    return buffer ? { buffer, mimeType: "x", size: buffer.length } : null;
  },
}));

import {
  request,
  resetWorld,
  TOKEN_A,
  TOKEN_A_SEM_PERMISSAO,
  TOKEN_B,
  USER_A,
  world,
} from "@/app/api/integrations/__tests__/harness";

import { GET as getLista } from "../[dealId]/anexos/route";
import { GET as getArquivo } from "../[dealId]/anexos/[messageId]/arquivo/route";

type Row = Record<string, unknown>;

const BASE = "/api/integrations/inscricao/negocios";
const DIA = 24 * 60 * 60 * 1000;
const ctxLista = (dealId: string) => ({ params: Promise.resolve({ dealId }) });
const ctxArq = (dealId: string, messageId: string) => ({ params: Promise.resolve({ dealId, messageId }) });

function url(org: string, file: string): string {
  return `/api/storage/${org}/inbound-media/${file}`;
}

function addMsg(over: Row = {}): Row {
  const row: Row = {
    id: `msg-${++world.seq}`,
    organizationId: "org-a",
    conversationId: "conv-1",
    direction: "in",
    isPrivate: false,
    mediaUrl: url("org-a", "in-1.jpg"),
    createdAt: new Date(Date.now() - DIA),
    ...over,
  };
  world.db.insert("message", row);
  return row;
}

function addFile(file: string, bytes: Buffer | number, org = "org-a"): void {
  const key = `${org}/inbound-media/${file}`;
  if (typeof bytes === "number") {
    h.sizes.set(key, bytes);
    h.files.set(key, Buffer.from("x"));
  } else {
    h.files.set(key, bytes);
  }
}

beforeEach(() => {
  resetWorld();
  h.audit.mockClear();
  h.files.clear();
  h.sizes.clear();
  world.db.insert(
    "deal",
    { id: "deal-1", organizationId: "org-a", number: 1389, contactId: "contact-1" },
    { id: "deal-b", organizationId: "org-b", number: 5, contactId: "contact-b" },
  );
  world.db.insert(
    "conversation",
    { id: "conv-1", organizationId: "org-a", contactId: "contact-1" },
    { id: "conv-2", organizationId: "org-a", contactId: "contact-1" },
    { id: "conv-outro", organizationId: "org-a", contactId: "contact-2" },
  );
});

describe("autenticação e permissão", () => {
  it("sem token: 401", async () => {
    const res = await getLista(request(`${BASE}/deal-1/anexos`), ctxLista("deal-1"));
    expect(res.status).toBe(401);
  });

  it("sessão (sem Bearer): 401 bearer_required", async () => {
    world.session = { user: { ...USER_A } };
    const res = await getLista(request(`${BASE}/deal-1/anexos`), ctxLista("deal-1"));
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("bearer_required");
  });

  it("sem permissão: 403 nas duas rotas", async () => {
    const a = await getLista(request(`${BASE}/deal-1/anexos`, { token: TOKEN_A_SEM_PERMISSAO }), ctxLista("deal-1"));
    const b = await getArquivo(
      request(`${BASE}/deal-1/anexos/m/arquivo`, { token: TOKEN_A_SEM_PERMISSAO }),
      ctxArq("deal-1", "m"),
    );
    expect(a.status).toBe(403);
    expect(b.status).toBe(403);
  });

  it("só deal:view (sem conversation:view): 403", async () => {
    world.permissions.set(USER_A.id, ["deal:view"]);
    const res = await getLista(request(`${BASE}/deal-1/anexos`, { token: TOKEN_A }), ctxLista("deal-1"));
    expect(res.status).toBe(403);
  });
});

describe("GET anexos", () => {
  it("negócio de outra org: 404", async () => {
    const res = await getLista(request(`${BASE}/deal-b/anexos`, { token: TOKEN_A }), ctxLista("deal-b"));
    expect(res.status).toBe(404);
    const res2 = await getLista(request(`${BASE}/deal-1/anexos`, { token: TOKEN_B }), ctxLista("deal-1"));
    expect(res2.status).toBe(404);
  });

  it("aceita o número público e devolve o contrato", async () => {
    addFile("in-1.jpg", Buffer.alloc(1234));
    const m = addMsg();
    const res = await getLista(request(`${BASE}/1389/anexos`, { token: TOKEN_A }), ctxLista("1389"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dealId).toBe("deal-1");
    expect(body.contatoId).toBe("contact-1");
    expect(body.anexos).toEqual([
      {
        id: m.id,
        conversaId: "conv-1",
        recebidoEm: (m.createdAt as Date).toISOString(),
        mimeType: "image/jpeg",
        nome: null,
        tamanhoBytes: 1234,
      },
    ]);
  });

  it("só recebidas, de MIME permitido, da janela e do contato; ignora o resto", async () => {
    const ok = [
      addMsg({ mediaUrl: url("org-a", "a.png") }),
      addMsg({ mediaUrl: url("org-a", "b.pdf"), conversationId: "conv-2" }),
      addMsg({ mediaUrl: url("org-a", "c.webp") }),
      addMsg({ mediaUrl: url("org-a", "d.gif") }),
    ];
    addMsg({ direction: "out" });
    addMsg({ direction: "system" });
    addMsg({ mediaUrl: url("org-a", "x.mp3") });
    addMsg({ mediaUrl: url("org-a", "x.mp4") });
    addMsg({ mediaUrl: url("org-a", "x.bin") });
    addMsg({ mediaUrl: null });
    addMsg({ mediaUrl: url("org-a", "velha.jpg"), createdAt: new Date(Date.now() - 8 * DIA) });
    addMsg({ conversationId: "conv-outro" });
    addMsg({ mediaUrl: url("org-b", "alheia.jpg") });
    addMsg({ mediaUrl: "https://evil.example.com/x.jpg" });
    addMsg({ mediaUrl: "https://lookaside.fbsbx.com/x.jpg" });
    addMsg({ isPrivate: true });
    addMsg({ organizationId: "org-b" });
    const res = await getLista(request(`${BASE}/deal-1/anexos`, { token: TOKEN_A }), ctxLista("deal-1"));
    const body = await res.json();
    expect(body.anexos.map((a: Row) => a.id).sort()).toEqual(ok.map((m) => m.id).sort());
    expect(body.anexos.map((a: Row) => a.mimeType).sort()).toEqual([
      "application/pdf",
      "image/gif",
      "image/png",
      "image/webp",
    ]);
  });

  it("dias amplia a janela; mais novos primeiro; limite corta", async () => {
    const velho = addMsg({ createdAt: new Date(Date.now() - 20 * DIA) });
    const meio = addMsg({ createdAt: new Date(Date.now() - 3 * DIA) });
    const novo = addMsg({ createdAt: new Date(Date.now() - 1 * DIA) });
    const r1 = await getLista(request(`${BASE}/deal-1/anexos?dias=30`, { token: TOKEN_A }), ctxLista("deal-1"));
    expect((await r1.json()).anexos.map((a: Row) => a.id)).toEqual([novo.id, meio.id, velho.id]);
    const r2 = await getLista(request(`${BASE}/deal-1/anexos?dias=30&limite=2`, { token: TOKEN_A }), ctxLista("deal-1"));
    expect((await r2.json()).anexos.map((a: Row) => a.id)).toEqual([novo.id, meio.id]);
    const r3 = await getLista(request(`${BASE}/deal-1/anexos`, { token: TOKEN_A }), ctxLista("deal-1"));
    expect((await r3.json()).anexos.map((a: Row) => a.id)).toEqual([novo.id, meio.id]);
  });

  it("limite aplica depois do filtro de MIME (áudio recente não ocupa vaga)", async () => {
    addMsg({ mediaUrl: url("org-a", "voz.ogg"), createdAt: new Date(Date.now() - 1000) });
    const foto = addMsg();
    const res = await getLista(request(`${BASE}/deal-1/anexos?limite=1`, { token: TOKEN_A }), ctxLista("deal-1"));
    expect((await res.json()).anexos.map((a: Row) => a.id)).toEqual([foto.id]);
  });

  it("parâmetros fora da faixa: 400", async () => {
    for (const q of ["dias=0", "dias=31", "dias=x", "limite=0", "limite=21"]) {
      const res = await getLista(request(`${BASE}/deal-1/anexos?${q}`, { token: TOKEN_A }), ctxLista("deal-1"));
      expect(res.status, q).toBe(400);
    }
  });

  it("negócio sem conversa: lista vazia", async () => {
    world.db.table("conversation").length = 0;
    const res = await getLista(request(`${BASE}/deal-1/anexos`, { token: TOKEN_A }), ctxLista("deal-1"));
    expect((await res.json()).anexos).toEqual([]);
  });
});

describe("GET arquivo", () => {
  const baixar = (dealId: string, messageId: string, token = TOKEN_A) =>
    getArquivo(request(`${BASE}/${dealId}/anexos/${messageId}/arquivo`, { token }), ctxArq(dealId, messageId));

  it("devolve os bytes com o Content-Type e audita sem dado pessoal", async () => {
    addFile("in-1.jpg", Buffer.from("conteudo-da-foto"));
    const m = addMsg();
    const res = await baixar("1389", m.id as string);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("conteudo-da-foto");
    expect(h.audit).toHaveBeenCalledTimes(1);
    const call = (h.audit.mock.calls[0] as unknown as [Row])[0];
    expect(call.entityId).toBe(m.id);
    expect(call.organizationId).toBe("org-a");
    expect((call.metadata as Row).source).toBe("integration:inscricao-anexos");
    expect(JSON.stringify(call)).not.toMatch(/in-1\.jpg|contact-1/);
  });

  it("PDF sai como application/pdf", async () => {
    addFile("doc.pdf", Buffer.from("%PDF-1.4"));
    const m = addMsg({ mediaUrl: url("org-a", "doc.pdf") });
    const res = await baixar("deal-1", m.id as string);
    expect(res.headers.get("content-type")).toBe("application/pdf");
  });

  it("mensagem de outro contato: 404", async () => {
    addFile("in-1.jpg", Buffer.from("x"));
    const m = addMsg({ conversationId: "conv-outro" });
    expect((await baixar("deal-1", m.id as string)).status).toBe(404);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("mensagem enviada (outbound): 404", async () => {
    addFile("in-1.jpg", Buffer.from("x"));
    const m = addMsg({ direction: "out" });
    expect((await baixar("deal-1", m.id as string)).status).toBe(404);
  });

  it("MIME não permitido, URL externa e storage de outra org: 404", async () => {
    addFile("a.mp3", Buffer.from("x"));
    addFile("alheia.jpg", Buffer.from("x"), "org-b");
    const ids = [
      addMsg({ mediaUrl: url("org-a", "a.mp3") }),
      addMsg({ mediaUrl: "https://evil.example.com/x.jpg" }),
      addMsg({ mediaUrl: url("org-b", "alheia.jpg") }),
    ].map((m) => m.id as string);
    for (const id of ids) expect((await baixar("deal-1", id)).status).toBe(404);
  });

  it("mensagem inexistente, de outra org e negócio de outra org: 404", async () => {
    addFile("in-1.jpg", Buffer.from("x"));
    const outraOrg = addMsg({ organizationId: "org-b" });
    expect((await baixar("deal-1", "nao-existe")).status).toBe(404);
    expect((await baixar("deal-1", outraOrg.id as string)).status).toBe(404);
    const m = addMsg();
    expect((await baixar("deal-b", m.id as string)).status).toBe(404);
  });

  it("arquivo ausente no storage: 404", async () => {
    const m = addMsg();
    expect((await baixar("deal-1", m.id as string)).status).toBe(404);
  });

  it("acima de 15 MB: 413 e sem auditoria", async () => {
    addFile("in-1.jpg", 15 * 1024 * 1024 + 1);
    const m = addMsg();
    expect((await baixar("deal-1", m.id as string)).status).toBe(413);
    expect(h.audit).not.toHaveBeenCalled();
  });
});
