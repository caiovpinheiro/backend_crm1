import { describe, expect, it } from "vitest";

import { checkCatalog, isBackupName, parseCatalogRow } from "@/services/privacy/catalog-check";
import type { RegistryEntry } from "@/services/privacy/contact-data-registry";

const REG: RegistryEntry[] = [
  { table: "messages", origin: "prisma", category: "com_fk", keys: { conversationId: "cascade" }, dataClass: "conteudo", deletion: "cascata", retention: null },
  { table: "ai_agent_runs", origin: "prisma", category: "sem_fk", keys: { contactId: "sem_fk" }, dataClass: "conteudo", deletion: "nao_alcanca", retention: null },
  { table: "_bkp_x", origin: "manual_producao", category: "backup", keys: {}, dataClass: "operacional", deletion: "sem_chave", retention: null },
];

describe("checkCatalog", () => {
  it("registro igual ao catálogo: sem divergência; ausência não é erro", () => {
    const r = checkCatalog(
      [
        { table: "messages", columns: ["id", "conversationId", "content"], fks: { conversationId: "c" } },
        { table: "ai_agent_runs", columns: ["id", "contactId"], fks: {} },
        { table: "deals_config", columns: ["id", "name"], fks: {} },
      ],
      REG,
      {},
    );
    expect(r.findings).toEqual([]);
    expect(r.absent.map((e) => e.table)).toEqual(["_bkp_x"]);
  });

  it("tabela nova com coluna de contato fora do registro", () => {
    const r = checkCatalog([{ table: "nova", columns: ["id", "contact_id"], fks: { contact_id: "n" } }], REG, {});
    expect(r.findings).toEqual([{ kind: "chave_fora_do_registro", table: "nova", detail: "contact_id:set_null" }]);
  });

  it("FK mudou no banco", () => {
    const r = checkCatalog([{ table: "ai_agent_runs", columns: ["contactId"], fks: { contactId: "c" } }], REG, {});
    expect(r.findings[0]).toMatchObject({ kind: "fk_divergente", detail: "contactId: registro sem_fk, banco cascade" });
  });

  it("coluna sensível sem chave: revisada passa, nova falha", () => {
    const t = [{ table: "grupo", columns: ["id", "phone", "rawBody"], fks: {} }];
    expect(checkCatalog(t, REG, { grupo: "motivo" }).findings).toEqual([]);
    expect(checkCatalog(t, REG, {}).findings[0]).toMatchObject({ kind: "sensivel_fora_do_registro", detail: "phone, rawBody" });
  });

  it("backup novo fora do registro", () => {
    const r = checkCatalog([{ table: "_bkp_deals_20270101", columns: ["id"], fks: {} }], REG, {});
    expect(r.findings[0]?.kind).toBe("backup_fora_do_registro");
    expect(isBackupName("_prisma_migrations")).toBe(false);
    expect(isBackupName("user_mfa_backup_codes")).toBe(false);
    expect(isBackupName("backup_ai_agent_configs_20261015_v74")).toBe(true);
  });

  it("parseCatalogRow lê colunas e FKs", () => {
    expect(
      parseCatalogRow({ table: "t", estRows: "10", bytes: null, columns: "id contactId", fks: "contactId:c organizationId:c" }),
    ).toEqual({ table: "t", columns: ["id", "contactId"], fks: { contactId: "c", organizationId: "c" }, estRows: 10, bytes: undefined });
  });
});
