/**
 * E0.2 — garantias estáticas da publicação sem bypass. Lê o código-fonte:
 *  1. Todo campo de id do schema da configuração está classificado: aponta
 *     para uma tabela de `CROSS_ORG_TABLES` ou é declarado não-referência.
 *  2. Só `agents.ts` grava a configuração publicada (`simpleConfig`), e só na
 *     criação (agente nasce desligado), no nome (PUT, com trilha) e na
 *     publicação. Escrita nova em outro lugar falha aqui.
 *  3. O nome do agente na configuração não chega ao prompt nem ao roteamento:
 *     o único leitor é o remetente da nota interna de resumo.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { CROSS_ORG_TABLES } from "../publish-guard";

const ROOT = join(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      sourceFiles(rel, out);
    } else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\./.test(name)) {
      out.push(rel);
    }
  }
  return out;
}
const ALL = [...sourceFiles("src"), ...sourceFiles("scripts")];

/** Campo de id → tabela de `CROSS_ORG_TABLES`, ou `null` com o porquê de não ser referência a banco. */
const ID_FIELDS: Record<string, string | { notDb: string }> = {
  channelId: "channels",
  allowedFlowId: "whatsapp_flow_definitions",
  allowedId: "tabulations",
  fallbackId: "tabulations",
  transferFallbackId: "tabulations",
  tabulationId: "tabulations",
  laterTabulationId: "tabulations",
  knowledgeDocId: "ai_agent_knowledge_docs",
  allowedKnowledgeDocId: "ai_agent_knowledge_docs",
  messageModelId: "message_templates",
  allowedMessageModelId: "message_templates",
  modelId: "message_templates",
  allowedProductId: "products",
  stageId: "stages",
  moveToStageId: "stages",
  reasonId: "loss_reasons",
  roleId: "roles",
  userId: "users",
  notifyUserId: "users",
  deliveryAgentId: "ai_agent_configs",
  nextAutomationStepId: "automation_steps",
  themeId: { notDb: "id interno de assunto, gerado dentro da própria configuração" },
  objectiveId: { notDb: "id interno de objetivo da missão, definido dentro da própria configuração" },
  voiceId: { notDb: "id da voz no provedor externo de fala" },
};

describe("referências da configuração a outras tabelas", () => {
  it("todo campo de id do schema da configuração está classificado", () => {
    const src = read("src/lib/ai-v2/config.ts");
    const found = new Set([...src.matchAll(/\b([a-zA-Z]+Id)s?\s*:/g)].map((m) => m[1]));
    const missing = [...found].filter((f) => !(f in ID_FIELDS));
    expect(missing, "campo de id novo: classifique em ID_FIELDS e, se for tabela, inclua em CROSS_ORG_TABLES").toEqual([]);
  });

  it("toda tabela apontada está em CROSS_ORG_TABLES", () => {
    const listed = new Set(CROSS_ORG_TABLES.map((t) => t.table));
    const tables = Object.values(ID_FIELDS).filter((v): v is string => typeof v === "string");
    expect(tables.filter((t) => !listed.has(t))).toEqual([]);
  });

  it("destinos de transferência também cobrem agente, departamento, regra e automação", () => {
    const listed = new Set(CROSS_ORG_TABLES.map((t) => t.table));
    for (const t of ["ai_agent_configs", "departments", "users", "distribution_rules", "automations"]) expect(listed.has(t), t).toBe(true);
  });
});

describe("escritas na configuração publicada", () => {
  it("nenhum SQL cru grava simpleConfig", () => {
    const offenders = ALL.filter((f) => /SET[\s\S]{0,200}?"simpleConfig"\s*=/.test(read(f)));
    expect(offenders).toEqual([]);
  });

  it("só agents.ts, voice.ts (chave de voz) e lgpd.ts (motor antigo) escrevem na linha do agente", () => {
    const writers = ALL.filter((f) => /aIAgentConfig\.(create|createMany|update|updateMany|upsert)\b|UPDATE\s+"?ai_agent_configs"?/.test(read(f))).map((f) => relative(".", f)).sort();
    expect(writers).toEqual(["src/services/ai-v2/agents.ts", "src/services/ai-v2/voice.ts", "src/services/lgpd.ts"]);
    expect(read("src/services/lgpd.ts")).not.toMatch(/simpleConfig/);
    expect(read("src/services/ai-v2/voice.ts")).not.toMatch(/simpleConfig/);
  });

  it("em agents.ts, simpleConfig só é gravado na criação, no nome e na publicação", () => {
    const src = read("src/services/ai-v2/agents.ts");
    const assigns = [...src.matchAll(/simpleConfig:\s*([^,\n}]+)/g)].map((m) => m[1].trim()).filter((v) => !/^(true|unknown|Record|V2AgentConfig)\b/.test(v));
    expect(assigns).toEqual(["config as unknown as Record<string", "config as unknown as Record<string"]);
    expect([...src.matchAll(/data\.simpleConfig\s*=/g)]).toHaveLength(1);
    expect(src).toMatch(/data\.simpleConfig = \{ \.\.\.agent\.simpleConfig, name: input\.name \}/);
  });
});

describe("nome do agente na configuração", () => {
  it("só é lido como remetente da nota interna de resumo", () => {
    const readers = ALL.flatMap((f) =>
      read(f)
        .split("\n")
        .map((line, i) => ({ f, i: i + 1, line }))
        .filter(({ line }) => /\b(config|cfg|agentConfig|publishedConfig|draftConfig|simpleConfig)\??\.name\b/.test(line)),
    );
    expect(readers.map((r) => `${r.f}: ${r.line.trim()}`)).toEqual(["src/services/ai-v2/summary.ts: senderName: args.config.name,"]);
  });
});

describe("permissão de quebra de vidro", () => {
  it("é chave de catálogo, separada de settings:ai e de ai_agent:edit", async () => {
    const { isValidPermissionKey } = await import("@/lib/authz/permissions");
    const { can } = await import("@/lib/authz");
    expect(isValidPermissionKey("ai_agent:publish_break_glass")).toBe(true);
    const ctx = (permissions: string[], isAdmin = false) =>
      ({ userId: "u", organizationId: "org", isSuperAdmin: false, isAdmin, permissions: new Set(permissions) }) as unknown as Parameters<typeof can>[0];
    // Papel que edita agentes, sem a permissão nova: não quebra o vidro.
    expect(can(ctx(["settings:ai", "ai_agent:edit", "ai_agent:view"]), "ai_agent:publish_break_glass")).toBe(false);
    // Concedida explicitamente, ou via curinga do recurso / ADMIN: quebra.
    expect(can(ctx(["ai_agent:publish_break_glass"]), "ai_agent:publish_break_glass")).toBe(true);
    expect(can(ctx(["ai_agent:*"]), "ai_agent:publish_break_glass")).toBe(true);
    expect(can(ctx([], true), "ai_agent:publish_break_glass")).toBe(true);
  });
});
