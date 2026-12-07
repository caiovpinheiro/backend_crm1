/**
 * Logs do CRM no MCP (`logs:read`) contra Postgres LOCAL: eventos,
 * estatísticas, chamadas e uso do sistema. Só gestor/admin; operador nunca;
 * texto de nota/mensagem, `meta` cru e URL de gravação nunca saem; PII
 * segue o toggle da org; isolamento entre orgs.
 */
import { createHash, randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// `services/calls` importa `auth-helpers` (next-auth), que não carrega no vitest;
// `list_calls` não usa nada dele.
vi.mock("@/lib/auth-helpers", () => ({ withResolvedContext: (fn: () => unknown) => fn() }));

import {
  hostnameFromConnectionUrl,
  isDigitalOceanManagedHost,
} from "@/lib/warn-public-do-managed-hosts";

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const LOCAL = isSafeLocalPostgres(process.env.DATABASE_URL);
const sfx = randomBytes(4).toString("hex");
const BASE = "http://localhost:3001";
const BASE_SCOPES = ["leads:read", "conversations:read", "messages:read", "metrics:read", "team:read", "campaigns:read"];
const WITH_LOGS = [...BASE_SCOPES, "logs:read"];
const ids: Record<string, string> = {};

type Row = { type: string; field?: string; to?: string; phone?: string; [k: string]: unknown };
type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const { POST } = await import("@/app/api/mcp/server/route");
  const res = await POST(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  expect(res.status).toBe(200);
  return (JSON.parse(await res.text()) as { result: ToolResult }).result;
}

async function connect(userId: string, orgId: string): Promise<string> {
  const oauth = await import("@/services/mcp/oauth");
  const c = await oauth.registerClient({ client_name: "Teste MCP Logs", redirect_uris: ["https://ok.example/cb"] }, null);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const v = await oauth.validateAuthorizeRequest({
    response_type: "code", client_id: c.client_id, redirect_uri: "https://ok.example/cb",
    code_challenge: challenge, code_challenge_method: "S256",
  });
  if (!v.ok) throw new Error(v.error.description);
  const ap = await oauth.approveAuthorization({ id: userId, organizationId: orgId }, v.value, v.value.requestedScopes);
  const code = new URL(ap.redirectTo).searchParams.get("code")!;
  const t = await oauth.exchangeAuthorizationCode({
    client: (await oauth.findClient(c.client_id))!, code, codeVerifier: verifier,
    redirectUri: "https://ok.example/cb", resource: null,
  });
  return t.access_token;
}

async function setOrg(orgId: string, actor: string, scopes: string[], extra: Record<string, unknown> = {}) {
  const { updateMcpOrgConfig } = await import("@/services/mcp/settings");
  await updateMcpOrgConfig(orgId, actor, { enabled: true, allowedScopes: scopes as never, ...extra });
}


describe.skipIf(!LOCAL)("MCP logs (Postgres local)", () => {
  beforeAll(async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    for (const k of ["A", "B"]) {
      ids[`org${k}`] = (await db.organization.create({ data: { name: `MCPL ${k} ${sfx}`, slug: `mcpl-${k.toLowerCase()}-${sfx}` }, select: { id: true } })).id;
    }
    const mk = async (key: string, org: string, role: "ADMIN" | "MANAGER" | "MEMBER") => {
      ids[key] = (await db.user.create({ data: { name: `U ${key}`, email: `mcpl-${key}-${sfx}@t.local`, role, organizationId: ids[org] }, select: { id: true } })).id;
    };
    await mk("adminA", "orgA", "ADMIN");
    await mk("managerA", "orgA", "MANAGER");
    await mk("memberA", "orgA", "MEMBER");
    await mk("adminB", "orgB", "ADMIN");
    const p = await db.pipeline.create({ data: { organizationId: ids.orgA, name: "Funil Logs", slug: `fl-${sfx}`, isDefault: true }, select: { id: true } });
    ids.pipeA = p.id;
    ids.st1 = (await db.stage.create({ data: { organizationId: ids.orgA, pipelineId: p.id, name: "Novo", slug: `n-${sfx}`, number: 1, position: 0 }, select: { id: true } })).id;
    ids.st2 = (await db.stage.create({ data: { organizationId: ids.orgA, pipelineId: p.id, name: "Proposta", slug: `pr-${sfx}`, number: 2, position: 1 }, select: { id: true } })).id;
    ids.contactA = (await db.contact.create({ data: { organizationId: ids.orgA, number: 1, name: "Maria Logs", phone: "5511987654321" }, select: { id: true } })).id;
    const contactB = (await db.contact.create({ data: { organizationId: ids.orgB, number: 1, name: "Cliente B" }, select: { id: true } })).id;
    ids.dealA = (await db.deal.create({ data: { organizationId: ids.orgA, number: 1, title: "Negócio Logs", value: 0, stageId: ids.st2, contactId: ids.contactA, ownerId: ids.adminA }, select: { id: true } })).id;

    const t = (min: number) => new Date(Date.now() - min * 60_000);
    const ev = (data: Record<string, unknown>) => db.activityEvent.create({ data: { organizationId: ids.orgA, ...data } as never });
    await ev({ occurredAt: t(50), type: "STAGE_CHANGED", entityType: "DEAL", entityId: ids.dealA, entityLabel: "Negócio Logs", dealId: ids.dealA, contactId: ids.contactA, actorType: "HUMAN", actorUserId: ids.adminA, meta: { from: { id: ids.st1, pipelineId: ids.pipeA }, to: { id: ids.st2, pipelineId: ids.pipeA } } });
    await ev({ occurredAt: t(40), type: "CONTACT_FIELD_CHANGED", entityType: "CONTACT", entityId: ids.contactA, entityLabel: "Maria Logs", contactId: ids.contactA, actorType: "HUMAN", actorUserId: ids.adminA, field: "phone", oldValue: "5511911112222", newValue: "5511987654321", meta: { field: "phone", label: "Telefone" } });
    await ev({ occurredAt: t(30), type: "NOTE_ADDED", entityType: "DEAL", entityId: ids.dealA, entityLabel: "Admin", dealId: ids.dealA, actorType: "HUMAN", actorUserId: ids.adminA, newValue: "NOTA-SEGREDO", meta: { preview: "NOTA-SEGREDO conteúdo interno", isPrivate: true } });
    await ev({ occurredAt: t(20), type: "MESSAGE_RECEIVED", entityType: "MESSAGE", entityId: "m1", entityLabel: "Maria Logs", contactId: ids.contactA, actorType: "INTEGRATION", actorLabel: "Maria Logs", actorSublabel: "5511987654321", meta: { preview: "MSG-SEGREDO olá" } });
    await ev({ occurredAt: t(10), type: "AI_AGENT_HANDOFF", entityType: "CONVERSATION", entityId: "c1", entityLabel: "Conversa #1", actorType: "AI", actorLabel: "Agente Bia", meta: { reason: "cliente pediu humano" } });
    await db.activityEvent.create({ data: { organizationId: ids.orgB, occurredAt: t(5), type: "DEAL_CREATED_B", entityType: "DEAL", entityId: "x", entityLabel: "Evento org B", actorType: "HUMAN" } as never });

    await db.call.create({ data: { organizationId: ids.orgA, direction: "INBOUND", status: "COMPLETED", provider: "test", providerCallId: `pa-${sfx}`, fromNumber: "5511987654321", toNumber: "551130000000", contactId: ids.contactA, startedAt: t(15), endedAt: t(12), durationSeconds: 180, recordingUrl: "https://rec.example/SEGREDO-GRAVACAO.mp3" } });
    await db.call.create({ data: { organizationId: ids.orgB, direction: "OUTBOUND", status: "MISSED", provider: "test", providerCallId: `pb-${sfx}`, fromNumber: "551130000001", toNumber: "5521999990000", contactId: contactB, startedAt: t(15) } });
  }, 90_000);

  afterAll(async () => {
    if (!ids.orgA) return;
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const orgs = [ids.orgA, ids.orgB];
    for (const m of ["mcpAuditLog", "mcpToken", "mcpConnection", "activityEvent", "call", "deal", "contact", "stage", "pipeline", "auditLog", "organizationSetting"] as const) {
      await (db[m] as unknown as { deleteMany: (a: unknown) => Promise<unknown> }).deleteMany({ where: { organizationId: { in: orgs } } });
    }
    await db.mcpOAuthClient.deleteMany({ where: { clientName: "Teste MCP Logs" } });
    await db.user.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.organization.deleteMany({ where: { id: { in: orgs } } });
  }, 60_000);

  const LOG_TOOLS = ["list_activity_log", "get_activity_stats", "list_calls", "get_system_usage"];

  it("logs:read vem desligado por padrão; sem o escopo as ferramentas recusam", async () => {
    const { parseMcpConfig } = await import("@/services/mcp/settings");
    expect(parseMcpConfig(null).allowedScopes).not.toContain("logs:read");
    await setOrg(ids.orgA, ids.adminA, BASE_SCOPES);
    const t = await connect(ids.adminA, ids.orgA);
    for (const tool of LOG_TOOLS) {
      const r = await call(t, tool);
      expect(r.isError, tool).toBe(true);
      expect(r.content[0].text).toContain("logs:read");
    }
  });

  it("admin: log de eventos da org, sem texto de nota/mensagem e com PII mascarada", async () => {
    await setOrg(ids.orgA, ids.adminA, WITH_LOGS);
    const t = await connect(ids.adminA, ids.orgA);
    const r = await call(t, "list_activity_log", { from: new Date(Date.now() - 3600_000).toISOString() });
    expect(r.isError).toBeFalsy();
    const items = r.structuredContent!.items as Row[];
    expect(items.map((i) => i.type)).toEqual(["AI_AGENT_HANDOFF", "MESSAGE_RECEIVED", "NOTE_ADDED", "CONTACT_FIELD_CHANGED", "STAGE_CHANGED"]);
    const stage = items.find((i) => i.type === "STAGE_CHANGED")!;
    expect(stage.stage).toEqual({ from: { id: ids.st1, name: "Novo", pipeline: "Funil Logs" }, to: { id: ids.st2, name: "Proposta", pipeline: "Funil Logs" } });
    expect(stage.actor).toMatchObject({ type: "pessoa", name: "U adminA" });
    const field = items.find((i) => i.type === "CONTACT_FIELD_CHANGED")!;
    expect(field.field).toBe("Telefone");
    expect(field.to).not.toContain("987654321");
    expect(items.find((i) => i.type === "AI_AGENT_HANDOFF")).toMatchObject({ actor: { type: "ia", name: "Agente Bia" }, reason: "cliente pediu humano" });
    const raw = JSON.stringify(r);
    expect(raw).not.toMatch(/SEGREDO|5511987654321|preview|"meta"/);
    expect(raw).not.toContain("Evento org B");
  });

  it("admin: filtros e paginação por cursor sem repetir", async () => {
    const t = await connect(ids.adminA, ids.orgA);
    const types = async (args: Record<string, unknown>) =>
      ((await call(t, "list_activity_log", args)).structuredContent!.items as { type: string }[]).map((i) => i.type);
    expect(await types({ actorTypes: ["ia"] })).toEqual(["AI_AGENT_HANDOFF"]);
    expect(await types({ types: ["note_added"] })).toEqual(["NOTE_ADDED"]);
    expect(await types({ pipelineId: ids.pipeA })).toEqual(["STAGE_CHANGED"]);
    expect(await types({ stageToId: ids.st2 })).toEqual(["STAGE_CHANGED"]);
    expect(await types({ contactId: ids.contactA, entityTypes: ["CONTACT"] })).toEqual(["CONTACT_FIELD_CHANGED"]);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = (await call(t, "list_activity_log", { limit: 2, ...(cursor ? { cursor } : {}) })).structuredContent!;
      seen.push(...(page.items as { id: string }[]).map((x) => x.id));
      if (!page.hasMore) break;
      cursor = page.nextCursor as string;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("estatísticas do log contam só a org", async () => {
    const t = await connect(ids.adminA, ids.orgA);
    const s = (await call(t, "get_activity_stats", { period: "last_7" })).structuredContent!;
    expect(s.total).toBe(5);
    expect(s.byActorType).toMatchObject({ pessoa: 3, ia: 1, integracao: 1 });
    expect((s.topTypes as { type: string }[]).map((x) => x.type)).not.toContain("DEAL_CREATED_B");
  });

  it("chamadas: número mascarado, sem URL da gravação, só da org", async () => {
    const t = await connect(ids.adminA, ids.orgA);
    const r = await call(t, "list_calls", {});
    expect(r.isError).toBeFalsy();
    const sc = r.structuredContent!;
    expect(sc.summary).toMatchObject({ total: 1, inbound: 1, outbound: 0, completed: 1 });
    const c = (sc.calls as Row[])[0];
    expect(c).toMatchObject({ direction: "INBOUND", status: "COMPLETED", durationSeconds: 180, hasRecording: true, contact: { name: "Maria Logs" } });
    expect(c.phone).not.toBe("5511987654321");
    expect(JSON.stringify(r)).not.toMatch(/SEGREDO-GRAVACAO|recordUrl|recordingUrl|5521999990000/);
  });

  it("PII liberada pela org: número e valores completos", async () => {
    await setOrg(ids.orgA, ids.adminA, WITH_LOGS, { exposeContactPii: true });
    const t = await connect(ids.adminA, ids.orgA);
    const calls = (await call(t, "list_calls", {})).structuredContent!.calls as { phone: string }[];
    expect(calls[0].phone).toBe("5511987654321");
    const log = (await call(t, "list_activity_log", { types: ["CONTACT_FIELD_CHANGED"] })).structuredContent!.items as { to: string }[];
    expect(log[0].to).toBe("5511987654321");
    await setOrg(ids.orgA, ids.adminA, WITH_LOGS, { exposeContactPii: false });
  });

  it("uso do sistema responde para o período", async () => {
    const t = await connect(ids.adminA, ids.orgA);
    const r = await call(t, "get_system_usage", { period: "today" });
    expect(r.isError).toBeFalsy();
    expect(Array.isArray(r.structuredContent!.users)).toBe(true);
  });

  it("gestor acessa; operador NUNCA, mesmo com o escopo ligado", async () => {
    await setOrg(ids.orgA, ids.adminA, WITH_LOGS, { allowAllUsers: true });
    const tm = await connect(ids.managerA, ids.orgA);
    expect((await call(tm, "list_activity_log", {})).isError).toBeFalsy();
    expect((await call(tm, "get_activity_stats", {})).isError).toBeFalsy();
    const to = await connect(ids.memberA, ids.orgA);
    for (const tool of LOG_TOOLS) {
      const r = await call(to, tool);
      expect(r.isError, tool).toBe(true);
      expect(r.content[0].text).toMatch(/gestores e administradores/);
    }
    await setOrg(ids.orgA, ids.adminA, WITH_LOGS, { allowAllUsers: false });
  });

  it("isolamento: org B só vê os próprios logs e chamadas", async () => {
    await setOrg(ids.orgB, ids.adminB, WITH_LOGS);
    const t = await connect(ids.adminB, ids.orgB);
    const items = (await call(t, "list_activity_log", {})).structuredContent!.items as { type: string }[];
    expect(items.map((i) => i.type)).toEqual(["DEAL_CREATED_B"]);
    const calls = (await call(t, "list_calls", {})).structuredContent!;
    expect(calls.total).toBe(1);
    expect(JSON.stringify(calls)).not.toContain("Maria Logs");
  });
});
