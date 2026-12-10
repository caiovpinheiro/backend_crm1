/**
 * E0.5a — registro de dado de contato contra o `schema.prisma` (CI, sem banco).
 *
 * Falha quando:
 *  - um model ganha coluna de contato ou conversa e não está no registro;
 *  - um model ganha coluna de telefone, e-mail, documento, corpo ou id
 *    externo sem chave e não está no registro nem na lista revisada;
 *  - a ação da FK declarada no schema diverge da registrada;
 *  - um prazo provisório (só contagem) vira alvo de apagamento em
 *    `retentionTargets()` sem passar pela E0.5c.
 *
 * A checagem contra o banco real (FK de migração, tabelas criadas em tempo
 * de execução, backups) é do teste de integração e do script de produção.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { retentionTargets } from "@/services/db-retention";
import {
  CONTACT_DATA_REGISTRY,
  KEY_COLUMNS,
  REVIEWED_WITHOUT_CONTACT_DATA,
  SENSITIVE_COLUMN_RE,
  type FkAction,
} from "@/services/privacy/contact-data-registry";

type SchemaModel = {
  model: string;
  table: string;
  columns: string[];
  /** coluna de contato/conversa → ação derivada do schema. */
  keys: Record<string, FkAction>;
};

/** FK que existe só na migração; a E0.11 declara a relação no schema. */
// E0.11 declarou no schema as FKs de ai_simple_turn_logs e ai_simple_conversation_states:
// nenhuma tabela fica mais só com FK na migração. Se surgir outra, liste aqui.
const FK_ONLY_IN_MIGRATION = new Set<string>();

function parseSchema(): SchemaModel[] {
  const text = readFileSync(path.resolve(__dirname, "../../../prisma/schema.prisma"), "utf8");
  const out: SchemaModel[] = [];
  for (const m of text.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const [, model, body] = m;
    const table = body.match(/@@map\("([^"]+)"\)/)?.[1] ?? model;
    const fields = [...body.matchAll(/^\s+(\w+)\s+([\w[\]?]+)([^\n]*)$/gm)].filter(([, name]) => !name.startsWith("@@"));
    const colOf = new Map<string, string>();
    for (const [, name, type, rest] of fields) {
      if (/^[A-Z]/.test(type.replace(/[[\]?]/g, "")) && !/^(String|Int|BigInt|Float|Decimal|Boolean|DateTime|Json|Bytes)$/.test(type.replace(/[[\]?]/g, ""))) {
        if (!rest.includes("@map")) continue; // relação ou enum sem @map: ver abaixo
      }
      colOf.set(name, rest.match(/@map\("([^"]+)"\)/)?.[1] ?? name);
    }
    // Enums são colunas: entram mesmo sem @map.
    for (const [, name, type, rest] of fields) {
      if (!colOf.has(name) && !rest.includes("@relation") && !/\[\]$/.test(type)) colOf.set(name, name);
    }
    const keys: Record<string, FkAction> = {};
    for (const field of ["contactId", "conversationId"]) {
      const col = colOf.get(field);
      if (!col) continue;
      const rel = fields.find(([, , , rest]) => new RegExp(`fields:\\s*\\[${field}\\]`).test(rest));
      if (!rel) {
        keys[col] = "sem_fk";
        continue;
      }
      const onDelete = rel[3].match(/onDelete:\s*(\w+)/)?.[1];
      const fieldType = fields.find(([, name]) => name === field)?.[2] ?? "";
      keys[col] =
        onDelete === "Cascade"
          ? "cascade"
          : onDelete === "SetNull"
            ? "set_null"
            : onDelete === "Restrict" || onDelete === "NoAction"
              ? "restrict"
              : // Padrão do Prisma: opcional → SetNull; obrigatório → Restrict.
                fieldType.endsWith("?")
                ? "set_null"
                : "restrict";
    }
    out.push({ model, table, columns: [...new Set(colOf.values())], keys });
  }
  return out;
}

const models = parseSchema();
const registry = new Map(CONTACT_DATA_REGISTRY.map((e) => [e.table, e]));

describe("(a) validação do schema Prisma: registro × schema.prisma (E0.5a)", () => {
  it("o parser achou os models", () => {
    expect(models.length).toBeGreaterThan(150);
    expect(models.find((m) => m.table === "messages")?.keys).toEqual({ conversationId: "cascade" });
    expect(models.find((m) => m.table === "deals")?.keys).toEqual({ contactId: "set_null" });
    expect(models.find((m) => m.table === "conversations")?.keys).toEqual({ contactId: "restrict" });
  });

  it("todo model com coluna de contato ou conversa está no registro", () => {
    const missing = models
      .filter((m) => Object.keys(m.keys).length > 0 && !registry.has(m.table))
      .map((m) => `${m.table} (${JSON.stringify(m.keys)})`);
    expect(missing, "Registre a tabela em src/services/privacy/contact-data-registry.ts").toEqual([]);
  });

  it("a ação da FK no schema bate com o registro", () => {
    const diverge: string[] = [];
    for (const m of models) {
      const entry = registry.get(m.table);
      if (!entry || FK_ONLY_IN_MIGRATION.has(m.table)) continue;
      for (const [col, action] of Object.entries(m.keys)) {
        if (entry.keys[col] !== action) diverge.push(`${m.table}.${col}: schema ${action}, registro ${entry.keys[col]}`);
      }
    }
    expect(diverge).toEqual([]);
  });

  it("as FKs de ai_simple_* declaradas pela E0.11 batem com o registro", () => {
    for (const t of ["ai_simple_turn_logs", "ai_simple_conversation_states"]) {
      expect(models.find((m) => m.table === t)?.keys.conversationId).toBe("cascade");
      expect(registry.get(t)?.keys.conversationId).toBe("cascade");
    }
  });

  it("todo model com coluna sensível e sem chave está no registro ou revisado", () => {
    const missing = models
      .filter((m) => Object.keys(m.keys).length === 0)
      .filter((m) => m.columns.some((c) => SENSITIVE_COLUMN_RE.test(c)))
      .filter((m) => !registry.has(m.table) && !(m.table in REVIEWED_WITHOUT_CONTACT_DATA))
      .map((m) => `${m.table}: ${m.columns.filter((c) => SENSITIVE_COLUMN_RE.test(c)).join(", ")}`);
    expect(missing, "Registre a tabela ou justifique em REVIEWED_WITHOUT_CONTACT_DATA").toEqual([]);
  });
});

describe("(a) coerência interna do registro", () => {
  it("sem tabela repetida nem tabela registrada e revisada ao mesmo tempo", () => {
    const names = CONTACT_DATA_REGISTRY.map((e) => e.table);
    expect(names.length).toBe(new Set(names).size);
    expect(names.filter((n) => n in REVIEWED_WITHOUT_CONTACT_DATA)).toEqual([]);
  });

  it("categoria, chaves e caminho de exclusão são coerentes", () => {
    const bad: string[] = [];
    for (const e of CONTACT_DATA_REGISTRY) {
      const actions = Object.values(e.keys);
      for (const col of Object.keys(e.keys)) {
        if (!(KEY_COLUMNS as readonly string[]).includes(col)) bad.push(`${e.table}: coluna ${col}`);
      }
      if (e.category === "sem_fk" && (actions.length === 0 || actions.some((a) => a !== "sem_fk"))) bad.push(`${e.table}: sem_fk`);
      if (e.category === "com_fk" && !actions.some((a) => a !== "sem_fk")) bad.push(`${e.table}: com_fk`);
      if ((e.category === "pii_sem_chave" || e.category === "raiz") && actions.length > 0) bad.push(`${e.table}: chave`);
      if (e.deletion === "cascata" && !actions.includes("cascade")) bad.push(`${e.table}: cascata sem FK cascade`);
      if (e.deletion === "anula_referencia" && !actions.includes("set_null")) bad.push(`${e.table}: anula sem SET NULL`);
      if (e.deletion === "nao_alcanca" && actions.some((a) => a !== "sem_fk")) bad.push(`${e.table}: nao_alcanca com FK`);
      if (e.deletion === "sem_chave" && actions.length > 0) bad.push(`${e.table}: sem_chave com chave`);
      if (e.retention && !(e.retention.days > 0)) bad.push(`${e.table}: prazo`);
    }
    expect(bad).toEqual([]);
  });

  it("cobre as 16 sem FK, as 14 com dado de contato sem chave e os 10 backups de produção", () => {
    const by = (c: string) => CONTACT_DATA_REGISTRY.filter((e) => e.category === c).map((e) => e.table);
    const semFk = CONTACT_DATA_REGISTRY.filter((e) => Object.values(e.keys).includes("sem_fk")).map((e) => e.table);
    expect(semFk).toHaveLength(16);
    expect(by("pii_sem_chave")).toHaveLength(14);
    expect(by("backup")).toHaveLength(10);
  });

  it("origem `migracao` é criada por uma migration.sql; `manual_producao` não é criada por nenhuma", () => {
    const dir = path.resolve(__dirname, "../../../prisma/migrations");
    const sql = readdirSync(dir)
      .map((m) => path.join(dir, m, "migration.sql"))
      .filter((f) => existsSync(f))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    const creates = (t: string) => new RegExp(`CREATE TABLE (IF NOT EXISTS )?"?${t}"?[\\s(]`, "i").test(sql);
    const wrong = CONTACT_DATA_REGISTRY.filter(
      (e) => (e.origin === "migracao" && !creates(e.table)) || (e.origin === "manual_producao" && creates(e.table)),
    ).map((e) => `${e.table} (${e.origin})`);
    expect(wrong).toEqual([]);
  });

  it("toda tabela com dado sem chave diz em que colunas o dado do contato fica", () => {
    const bad = CONTACT_DATA_REGISTRY.filter(
      (e) => (e.category === "pii_sem_chave") !== ((e.contactColumns?.length ?? 0) > 0),
    ).map((e) => e.table);
    expect(bad).toEqual([]);
  });

  it("prazo declarado é o mesmo de retentionTargets(); provisório nunca é alvo de apagamento", () => {
    const targets = new Map(retentionTargets().map((t) => [t.table, t]));
    for (const e of CONTACT_DATA_REGISTRY) {
      if (!e.retention) continue;
      if (e.retention.status === "declarado") {
        const t = targets.get(e.table);
        expect(t, e.table).toBeDefined();
        expect([t!.column, t!.days, t!.onlyWhere]).toEqual([e.retention.column, e.retention.days, e.retention.onlyWhere]);
      } else {
        expect(targets.has(e.table), `${e.table} é provisório: só a E0.5c pode torná-lo alvo de apagamento`).toBe(false);
      }
    }
    // E todo alvo de apagamento está no registro como declarado.
    for (const t of targets.keys()) expect(registry.get(t)?.retention?.status, t).toBe("declarado");
  });
});
