import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.META_WHATSAPP_ACCESS_TOKEN = "env-token";
  process.env.META_WHATSAPP_PHONE_NUMBER_ID = "env-phone";
});

import { envFallbackAllowedForOrg, metaClientFromConfig } from "@/lib/meta-whatsapp/client";

const own = { accessToken: "tok-B", phoneNumberId: "phone-B" };

describe("metaClientFromConfig × fallback de ambiente", () => {
  beforeEach(() => {
    delete process.env.META_ENV_FALLBACK_ORG_IDS;
  });
  afterEach(() => {
    delete process.env.META_ENV_FALLBACK_ORG_IDS;
  });

  it("org com canal próprio usa o próprio número", () => {
    const c = metaClientFromConfig(own, { organizationId: "org-B" });
    expect(c.configured).toBe(true);
    expect(c.phoneId).toBe("phone-B");
  });

  it("org sem canal (config nula) falha fechado: não usa o número do ambiente", () => {
    const c = metaClientFromConfig(null, { organizationId: "org-B" });
    expect(c.configured).toBe(false);
  });

  it("canal sem credencial também não cai no ambiente", () => {
    expect(metaClientFromConfig({ phoneNumberId: "x" }).configured).toBe(false);
    expect(metaClientFromConfig({ accessToken: "enc:v1:lixo", phoneNumberId: "x" }).configured).toBe(false);
  });

  it("cross-org: org B nunca recebe o número do ambiente nem o de A", () => {
    const b = metaClientFromConfig(null, { organizationId: "org-B" });
    expect(b.phoneId).not.toBe("env-phone");
    expect(b.phoneId).toBe("");
  });

  it("uso de sistema explícito (allowEnvFallback: true) mantém o ambiente", () => {
    expect(metaClientFromConfig(null, { allowEnvFallback: true }).phoneId).toBe("env-phone");
  });

  it("parâmetro por org: só a org listada mantém o fallback", () => {
    process.env.META_ENV_FALLBACK_ORG_IDS = "org-A, org-C";
    expect(envFallbackAllowedForOrg("org-A")).toBe(true);
    expect(envFallbackAllowedForOrg("org-B")).toBe(false);
    expect(metaClientFromConfig(null, { organizationId: "org-A" }).phoneId).toBe("env-phone");
    expect(metaClientFromConfig(null, { organizationId: "org-B" }).configured).toBe(false);
    expect(metaClientFromConfig(null).configured).toBe(false);
  });

  it("'*' restaura o comportamento antigo; allowEnvFallback:false ainda bloqueia", () => {
    process.env.META_ENV_FALLBACK_ORG_IDS = "*";
    expect(metaClientFromConfig(null, { organizationId: "org-B" }).phoneId).toBe("env-phone");
    expect(metaClientFromConfig(null, { allowEnvFallback: false }).configured).toBe(false);
  });
});
