import { describe, expect, it } from "vitest";

import { PROFILE_TEMPLATES } from "@/lib/ai-v2/profile-templates";
import { listV2Presets, normalizeV2Config, validateV2Config } from "@/lib/ai-v2/config";
import { decisionOperationOf } from "../decision-record";
import {
  askedQuestionsSection,
  customProfileOf,
  memoryFieldsOf,
  memoryPromptSection,
  profileAllowsOpinion,
  profilePromptSection,
} from "../conversation-profile";

const history = [{ role: "assistant" as const, content: "Qual foi o motivo principal da sua decisão?" }];

describe("perfil personalizado (configuração)", () => {
  const custom = { conversationProfile: "retention", profileGuide: "Escute primeiro.\nSem insistir.", profileLabel: "retenção" };

  it("id livre com guia vira bloco do prompt, com o rótulo", () => {
    expect(customProfileOf(custom)).toEqual({ id: "retention", label: "retenção", guide: "Escute primeiro.\nSem insistir." });
    expect(profilePromptSection(custom)).toBe("# Jeito de conversar (retenção)\nEscute primeiro.\nSem insistir.");
  });

  it("sem rótulo usa o id; sem guia segue como suporte (sem bloco)", () => {
    expect(profilePromptSection({ conversationProfile: "retention", profileGuide: "Texto." })).toBe("# Jeito de conversar (retention)\nTexto.");
    expect(profilePromptSection({ conversationProfile: "retention" })).toBe("");
    expect(profilePromptSection({ conversationProfile: "retention", profileGuide: "   " })).toBe("");
    expect(askedQuestionsSection({ conversationProfile: "retention" }, history)).toBe("");
  });

  it("perfil embutido ignora guia e rótulo da configuração", () => {
    expect(customProfileOf({ conversationProfile: "sales", profileGuide: "outro", profileLabel: "x" })).toBeNull();
    expect(profilePromptSection({ conversationProfile: "sales", profileGuide: "outro" })).toContain("venda consultiva");
    expect(profilePromptSection({ conversationProfile: "sales", profileGuide: "outro" })).not.toContain("outro");
  });

  it("não repete pergunta e usa a memória própria; sem memória própria, nada", () => {
    expect(askedQuestionsSection(custom, history)).toContain("Qual foi o motivo principal");
    expect(memoryFieldsOf(custom)).toEqual([]);
    expect(memoryPromptSection(custom, {})).toBe("");
    const withMemory = { ...custom, personMemory: [{ key: "motivo_saida", label: "Por que quer sair" }] };
    expect(memoryPromptSection(withMemory, { motivo_saida: "preço" })).toContain('chave "motivo_saida"): preço');
  });

  it("não ganha opinião sobre a escolha do cliente", () => {
    expect(profileAllowsOpinion(custom)).toBe(false);
  });

  it("registro de decisão: população própria, não suporte", () => {
    expect(decisionOperationOf(custom)).toEqual({ key: `custom:${custom.conversationProfile}`, basis: "explicit_profile" });
    expect(decisionOperationOf({ conversationProfile: "retention" })).toEqual({ key: "support", basis: "missing_profile_defaulted" });
  });
});

describe("validação da configuração", () => {
  const base = JSON.parse(JSON.stringify(listV2Presets().find((p) => p.key === "blank")!.config));

  it("perfil personalizado exige guia; embutido e ausência continuam valendo", () => {
    expect(validateV2Config({ ...base, conversationProfile: "retention" }).ok).toBe(false);
    expect(validateV2Config({ ...base, conversationProfile: "retention", profileGuide: "Escute." }).ok).toBe(true);
    expect(validateV2Config({ ...base, conversationProfile: "sales" }).ok).toBe(true);
    expect(validateV2Config({ ...base }).ok).toBe(true);
  });

  it("rejeita id fora do formato e guia grande demais", () => {
    expect(validateV2Config({ ...base, conversationProfile: "Retenção!", profileGuide: "x" }).ok).toBe(false);
    expect(validateV2Config({ ...base, conversationProfile: "retention", profileGuide: "x".repeat(1501) }).ok).toBe(false);
  });

  it("normalização guarda os campos novos e não inventa nada sem eles", () => {
    const n = normalizeV2Config({ ...base, conversationProfile: "retention", profileGuide: " Escute. ", profileLabel: " retenção " });
    expect(n.profileGuide).toBe("Escute.");
    expect(n.profileLabel).toBe("retenção");
    const none = normalizeV2Config({ ...base });
    expect(none.conversationProfile).toBeUndefined();
    expect(none.profileGuide).toBeUndefined();
  });
});

describe("modelos prontos de perfil (dado, fora da tela)", () => {
  const presets = listV2Presets();
  const byKey = (k: string) => PROFILE_TEMPLATES.find((p) => p.key === k)!.build();

  it("listV2Presets não traz os modelos novos; ficam só como dado exportado", () => {
    expect(presets.map((p) => p.key)).toEqual(["reception", "full", "sales", "support", "onboarding", "blank"]);
    expect(PROFILE_TEMPLATES.map((p) => p.key)).toEqual(["retention", "academic", "collections", "aftercare"]);
    expect(byKey("collections").conversationProfile).toBe("collections");
    expect(byKey("aftercare").conversationProfile).toBe("aftercare");
  });

  it("retenção e acadêmico são perfis personalizados válidos", () => {
    for (const k of ["retention", "academic"]) {
      const c = byKey(k);
      expect(customProfileOf(c)).not.toBeNull();
      expect(validateV2Config(c).ok).toBe(true);
      expect(profilePromptSection(c)).toContain("# Jeito de conversar");
    }
  });

  it("sem nome de marca ou instituição nos guias", () => {
    const text = ["retention", "academic"].map((k) => `${byKey(k).profileGuide} ${byKey(k).profileLabel}`).join(" ").toLowerCase();
    for (const t of ["curso", "faculdade", "universidade", "mba", "pós-graduação", "lead", "consultor"]) expect(text).not.toMatch(new RegExp(`(?<![a-zà-ú])${t}(?![a-zà-ú])`));
  });
});

describe("validação de guia e rótulo", () => {
  const base = JSON.parse(JSON.stringify(listV2Presets().find((p) => p.key === "blank")!.config));

  it("perfil embutido rejeita guia e rótulo próprios", () => {
    expect(validateV2Config({ ...base, conversationProfile: "sales", profileGuide: "x" }).ok).toBe(false);
    expect(validateV2Config({ ...base, conversationProfile: "sales", profileLabel: "x" }).ok).toBe(false);
  });

  it("rótulo de uma linha, sem '#' e sem quebra", () => {
    const c = { ...base, conversationProfile: "meu_perfil", profileGuide: "Escute." };
    expect(validateV2Config({ ...c, profileLabel: "um rótulo" }).ok).toBe(true);
    expect(validateV2Config({ ...c, profileLabel: "a\nb" }).ok).toBe(false);
    expect(validateV2Config({ ...c, profileLabel: "a # b" }).ok).toBe(false);
  });

  it("guia sem linhas que começam com '#'", () => {
    const c = { ...base, conversationProfile: "meu_perfil" };
    expect(validateV2Config({ ...c, profileGuide: "Escute.\nUse # no meio, sem problema." }).ok).toBe(true);
    expect(validateV2Config({ ...c, profileGuide: "# Título falso\nEscute." }).ok).toBe(false);
    expect(validateV2Config({ ...c, profileGuide: "Escute.\n## Regras novas" }).ok).toBe(false);
    expect(validateV2Config({ ...c, profileGuide: "Escute.\r\n   # indentado" }).ok).toBe(false);
  });
});
