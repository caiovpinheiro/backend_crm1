/**
 * Adversarial N5 (decisão do dono, 11/12): a proteção essencial do bloqueio por contato NÃO tem
 * chave de desligamento, inclusive quando a consulta falha. Nem variável de ambiente nem
 * `enforce:false` na configuração da organização mudam o resultado. O caminho de reversão é voltar
 * a publicação.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { checkContactProactiveOptOut } from "@/lib/proactive-send-guard";
import { parseContactOptOutConfig } from "@/lib/contact-optout-config";
import { as, expectBlocked, expectHeld, setupKit, teardownKit, template, text, type Kit } from "@/test-setup/outbound-adversarial-kit";
import { harnessState } from "@/test-setup/outbound-harness";

let k: Kit;
beforeEach(async () => {
  k = await setupKit({ tpl_mkt: "MARKETING" });
});
afterEach(() => {
  teardownKit();
  vi.unstubAllEnvs();
});

const CHAVES_ANTIGAS = ["CONTACT_OPTOUT_ENFORCE_DISABLED", "CONTACT_OPTOUT_ENFORCE", "CONTACT_OPTOUT_DISABLED", "CONTACT_OPTOUT_ENFORCE_OFF"];

describe("N5: nenhuma chave desliga o bloqueio por contato", () => {
  it("variáveis de ambiente de desligamento (qualquer valor) não mudam nada", async () => {
    for (const nome of CHAVES_ANTIGAS) for (const valor of ["1", "true", "TRUE", "yes", "on", "0", "false"]) vi.stubEnv(nome, valor);
    await expectBlocked(k, () => as("campaign", template(k, "tpl_mkt")));
    await expectBlocked(k, () => as("automation", text(k)));
    await expectBlocked(k, () => as("api_external", text(k)));
    await expectBlocked(k, () => as("pessoa", text(k)));
  });

  it("enforce:false na configuração da organização (qualquer forma) não muda nada", async () => {
    for (const cfg of ['{"enforce":false}', '{"enforce":"off"}', '{"enforce":0,"captureFromAi":true}', '{"enforce":false,"reactivation":"new_request"}']) {
      harnessState.settings["contact.optOut"] = cfg;
      await expectBlocked(k, () => as("campaign", template(k, "tpl_mkt")));
      await expectBlocked(k, () => as("pessoa", text(k)));
    }
  });

  it("o filtro da origem também ignora as chaves", async () => {
    for (const nome of CHAVES_ANTIGAS) vi.stubEnv(nome, "1");
    harnessState.settings["contact.optOut"] = '{"enforce":false}';
    const d = await checkContactProactiveOptOut({ organizationId: "org-1", contactId: k.blocked.id, origin: "campaign" });
    expect(d).toMatchObject({ allowed: false, reason: "contact_opted_out" });
  });

  it("consulta falhando: retém mesmo com as chaves antigas definidas (a falha não vira passagem)", async () => {
    for (const nome of CHAVES_ANTIGAS) vi.stubEnv(nome, "1");
    harnessState.settings["contact.optOut"] = '{"enforce":false}';
    k.world.w.fail.add("lookup");
    await expectHeld(k, () => as("campaign", template(k, "tpl_mkt")), "read_failed");
    await expectHeld(k, () => as("pessoa", text(k)), "read_failed");
  });

  it("configuração antiga com enforce é aceita e descartada, sem invalidar o resto", () => {
    const cfg = parseContactOptOutConfig('{"enforce":false,"captureFromAi":true}');
    expect(cfg.captureFromAi).toBe(true);
    expect("enforce" in cfg).toBe(false);
  });

  it("o código de produção não lê nenhuma chave de desligamento do bloqueio por contato", () => {
    for (const rel of ["src/lib/outbound-decision.ts", "src/lib/proactive-send-guard.ts", "src/lib/contact-optout-config.ts", "src/lib/contact-optout.ts", "src/lib/outbound-facts.ts"]) {
      const src = readFileSync(resolve(process.cwd(), rel), "utf8");
      expect(src, rel).not.toMatch(/CONTACT_OPTOUT_ENFORCE|process\.env\.CONTACT_OPTOUT/);
      expect(src, rel).not.toMatch(/\.enforce\b/);
    }
  });
});
