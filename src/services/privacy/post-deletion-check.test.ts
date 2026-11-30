/** (e) Verificação pós-exclusão: só leitura, só contagem, toda coluna de chave do registro. */
import { describe, expect, it, vi } from "vitest";

import { CONTACT_DATA_REGISTRY } from "@/services/privacy/contact-data-registry";
import {
  postDeletionSql,
  postDeletionTargets,
  verifyPostDeletion,
} from "@/services/privacy/post-deletion-check";

describe("(e) verificação pós-exclusão", () => {
  it("cobre toda coluna de chave registrada, com o alvo certo", () => {
    const targets = postDeletionTargets();
    const expected = CONTACT_DATA_REGISTRY.flatMap((e) => Object.keys(e.keys)).length;
    expect(targets).toHaveLength(expected);
    expect(targets.find((t) => t.table === "ai_v2_scheduled_sends" && t.column === "contactId")?.refersTo).toBe("contact");
    expect(targets.find((t) => t.table === "_restore_inbox_20260821" && t.column === "conversation_id")?.refersTo).toBe("conversation");
  });

  it("todo SQL é SELECT count, sem devolver linha", () => {
    for (const t of postDeletionTargets()) {
      expect(postDeletionSql(t)).toMatch(/^SELECT count\(\*\)::int AS n FROM "[A-Za-z0-9_]+" WHERE "[A-Za-z_]+" (= \$1|= ANY\(\$1::text\[\]\))$/);
    }
  });

  it("abre READ ONLY, pula tabela ausente e devolve só contagens", async () => {
    const exec = vi.fn().mockResolvedValue(0);
    const query = vi.fn(async (sql: string, arg: unknown) => {
      if (sql.includes("to_regclass")) return [{ ok: arg !== '"_bkp_dbcrm_deals"' }];
      return [{ n: 2 }];
    });
    const db = { $transaction: async (fn: (tx: unknown) => unknown) => fn({ $queryRawUnsafe: query, $executeRawUnsafe: exec }) };
    const rows = await verifyPostDeletion(db as never, { contactId: "c1", conversationIds: ["v1"] });
    expect(exec.mock.calls[0][0]).toBe("SET TRANSACTION READ ONLY");
    expect(exec).toHaveBeenCalledTimes(1);
    expect(rows.find((r) => r.table === "_bkp_dbcrm_deals")?.remaining).toBeNull();
    expect(rows.find((r) => r.table === "ai_agent_runs" && r.column === "contactId")).toMatchObject({ remaining: 2, deletion: "nao_alcanca" });
    expect(query.mock.calls.filter(([sql]) => !String(sql).includes("to_regclass")).every(([sql]) => String(sql).startsWith("SELECT count(*)"))).toBe(true);
  });
});
