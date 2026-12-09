/**
 * Rotas `/api/integrations/inscricao/negocios/:dealId/documentos*`:
 *   - só Bearer, permissões `deal:view` + `contact:view`;
 *   - lista os arquivos dos campos DOCUMENT do negócio e do contato dele
 *     (`[{url,name,mimeType}]` ou URLs separadas por vírgula);
 *   - ignora campo de outro tipo, URL de outra org/bucket, MIME proibido, outro negócio;
 *   - download: bytes, 404 para id desconhecido, 413 acima de 15 MB, AuditLog sem dado pessoal.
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

import { GET as getLista } from "../[dealId]/documentos/route";
import { GET as getArquivo } from "../[dealId]/documentos/[documentoId]/arquivo/route";
import { parseDocumentos } from "@/services/inscricao-documentos";

const BASE = "/api/integrations/inscricao/negocios";
const ctxLista = (dealId: string) => ({ params: Promise.resolve({ dealId }) });
const ctxArq = (dealId: string, documentoId: string) => ({ params: Promise.resolve({ dealId, documentoId }) });
const url = (org: string, file: string, bucket = "inbound-media") => `/api/storage/${org}/${bucket}/${file}`;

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
    { id: "deal-2", organizationId: "org-a", number: 1390, contactId: "contact-2" },
    { id: "deal-b", organizationId: "org-b", number: 5, contactId: "contact-b" },
  );
  world.db.insert(
    "customField",
    { id: "cf-enem", organizationId: "org-a", name: "enem_notas", label: "Enem Notas", type: "DOCUMENT", entity: "deal" },
    { id: "cf-rg", organizationId: "org-a", name: "rg", label: "RG", type: "DOCUMENT", entity: "contact" },
    { id: "cf-texto", organizationId: "org-a", name: "obs", label: "Obs", type: "TEXT", entity: "deal" },
  );
});

function setDeal(dealId: string, customFieldId: string, value: string): void {
  world.db.insert("dealCustomFieldValue", { id: `v-${++world.seq}`, organizationId: "org-a", dealId, customFieldId, value });
}

describe("autenticação e permissão", () => {
  it("sem token: 401", async () => {
    const res = await getLista(request(`${BASE}/deal-1/documentos`), ctxLista("deal-1"));
    expect(res.status).toBe(401);
  });

  it("sessão (sem Bearer): 401 bearer_required", async () => {
    world.session = { user: { ...USER_A } };
    const res = await getLista(request(`${BASE}/deal-1/documentos`), ctxLista("deal-1"));
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("bearer_required");
  });

  it("sem permissão: 403 nas duas rotas", async () => {
    const a = await getLista(request(`${BASE}/deal-1/documentos`, { token: TOKEN_A_SEM_PERMISSAO }), ctxLista("deal-1"));
    const b = await getArquivo(
      request(`${BASE}/deal-1/documentos/x/arquivo`, { token: TOKEN_A_SEM_PERMISSAO }),
      ctxArq("deal-1", "x"),
    );
    expect(a.status).toBe(403);
    expect(b.status).toBe(403);
  });

  it("só deal:view (sem contact:view): 403", async () => {
    world.permissions.set(USER_A.id, ["deal:view"]);
    const res = await getLista(request(`${BASE}/deal-1/documentos`, { token: TOKEN_A }), ctxLista("deal-1"));
    expect(res.status).toBe(403);
  });
});

describe("GET documentos", () => {
  it("negócio de outra org: 404", async () => {
    const res = await getLista(request(`${BASE}/deal-b/documentos`, { token: TOKEN_A }), ctxLista("deal-b"));
    expect(res.status).toBe(404);
    const res2 = await getLista(request(`${BASE}/deal-1/documentos`, { token: TOKEN_B }), ctxLista("deal-1"));
    expect(res2.status).toBe(404);
  });

  it("lista o boletim do campo do negócio e o RG do contato, pelo número público", async () => {
    addFile("boletim.pdf", Buffer.alloc(2048));
    addFile("rg.jpg", Buffer.alloc(100));
    setDeal("deal-1", "cf-enem", JSON.stringify([{ url: url("org-a", "boletim.pdf"), name: "boletim.pdf", mimeType: "application/pdf" }]));
    world.db.insert("contactCustomFieldValue", {
      id: "cv-1", organizationId: "org-a", contactId: "contact-1", customFieldId: "cf-rg", value: url("org-a", "rg.jpg"),
    });
    const res = await getLista(request(`${BASE}/1389/documentos`, { token: TOKEN_A }), ctxLista("1389"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dealId).toBe("deal-1");
    expect(body.documentos).toEqual([
      {
        id: "n-cf-enem-0",
        origem: "negocio",
        campo: { id: "cf-enem", nome: "enem_notas", rotulo: "Enem Notas" },
        nome: "boletim.pdf",
        mimeType: "application/pdf",
        tamanhoBytes: 2048,
      },
      {
        id: "c-cf-rg-0",
        origem: "contato",
        campo: { id: "cf-rg", nome: "rg", rotulo: "RG" },
        nome: null,
        mimeType: "image/jpeg",
        tamanhoBytes: 100,
      },
    ]);
  });

  it("ignora campo de outro tipo, outra org, outro bucket, MIME proibido e outro negócio", async () => {
    setDeal("deal-1", "cf-texto", url("org-a", "a.jpg"));
    setDeal(
      "deal-1",
      "cf-enem",
      JSON.stringify([
        { url: url("org-b", "b.jpg") },
        { url: url("org-a", "c.jpg", "avatars") },
        { url: url("org-a", "d.exe") },
        { url: "https://externo.com/e.jpg" },
      ]),
    );
    setDeal("deal-2", "cf-enem", JSON.stringify([{ url: url("org-a", "f.jpg") }]));
    const res = await getLista(request(`${BASE}/deal-1/documentos`, { token: TOKEN_A }), ctxLista("deal-1"));
    expect((await res.json()).documentos).toEqual([]);
  });
});

describe("GET documentos/:id/arquivo", () => {
  it("devolve os bytes e grava AuditLog sem dado pessoal", async () => {
    addFile("boletim.png", Buffer.from("PNGDATA"));
    setDeal("deal-1", "cf-enem", JSON.stringify([{ url: url("org-a", "boletim.png"), name: "Boletim Fulano.png" }]));
    const res = await getArquivo(
      request(`${BASE}/deal-1/documentos/n-cf-enem-0/arquivo`, { token: TOKEN_A }),
      ctxArq("deal-1", "n-cf-enem-0"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("PNGDATA");
    expect(h.audit).toHaveBeenCalledTimes(1);
    const arg = JSON.stringify(h.audit.mock.calls[0]);
    expect(arg).toContain("integration:inscricao-documentos");
    expect(arg).not.toContain("Fulano");
  });

  it("id desconhecido ou de outro negócio: 404", async () => {
    addFile("f.jpg", Buffer.from("x"));
    setDeal("deal-2", "cf-enem", JSON.stringify([{ url: url("org-a", "f.jpg") }]));
    const res = await getArquivo(
      request(`${BASE}/deal-1/documentos/n-cf-enem-0/arquivo`, { token: TOKEN_A }),
      ctxArq("deal-1", "n-cf-enem-0"),
    );
    expect(res.status).toBe(404);
  });

  it("acima de 15 MB: 413", async () => {
    addFile("grande.pdf", 16 * 1024 * 1024);
    setDeal("deal-1", "cf-enem", JSON.stringify([{ url: url("org-a", "grande.pdf") }]));
    const res = await getArquivo(
      request(`${BASE}/deal-1/documentos/n-cf-enem-0/arquivo`, { token: TOKEN_A }),
      ctxArq("deal-1", "n-cf-enem-0"),
    );
    expect(res.status).toBe(413);
  });
});

describe("parseDocumentos", () => {
  it("aceita JSON de DOCUMENT, URLs separadas por vírgula e ignora lixo", () => {
    expect(parseDocumentos('[{"url":"/api/storage/o/inbound-media/a.pdf","name":"a.pdf"}]')).toEqual([
      { url: "/api/storage/o/inbound-media/a.pdf", nome: "a.pdf" },
    ]);
    expect(parseDocumentos("/api/storage/o/inbound-media/a.jpg, https://x.com/b.jpg")).toEqual([
      { url: "/api/storage/o/inbound-media/a.jpg", nome: null },
    ]);
    expect(parseDocumentos("[quebrado")).toEqual([]);
    expect(parseDocumentos("")).toEqual([]);
  });
});
