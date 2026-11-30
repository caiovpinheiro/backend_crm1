import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * E0.7d — as duas portas que GRAVAM sugestão automática no rascunho:
 * aplicar revisão (`applyReviewSuggestions`) e aplicar proposta da escuta
 * (`applyListenProposal`). Campo protegido, caminho inválido ou operação
 * desconhecida: nada é gravado. A checagem é refeita na hora de aplicar,
 * com a configuração atual — sugestão marcada como aplicável antes desta
 * mudança também é barrada. Banco e agente simulados; sem modelo.
 */

const mocks = vi.hoisted(() => ({
  reviewRow: null as Record<string, unknown> | null,
  proposalRow: null as Record<string, unknown> | null,
  exec: [] as Array<{ sql: string; params: unknown[] }>,
  getV2Agent: vi.fn(),
  saveDraft: vi.fn(async (..._a: unknown[]) => undefined),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    $queryRawUnsafe: vi.fn(async (sql: string) => {
      if (sql.includes(`FROM "ai_v2_config_reviews"`)) return mocks.reviewRow ? [mocks.reviewRow] : [];
      if (sql.includes(`FROM "ai_v2_listen_proposals"`)) return mocks.proposalRow ? [mocks.proposalRow] : [];
      return [];
    }),
    $executeRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => {
      mocks.exec.push({ sql, params });
      return 1;
    }),
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("../agents", () => ({ getV2Agent: mocks.getV2Agent, saveV2AgentDraft: mocks.saveDraft }));

import { normalizeV2Config } from "@/lib/ai-v2/config";
import { applyReviewSuggestions } from "../config-review";
import { applyListenProposal } from "../listen";

const config = normalizeV2Config({
  name: "Agente",
  tone: "Cordial",
  groundingCheck: "model",
  themes: [{ id: "t1", name: "Entrega", when: ["prazo"], examples: [], instructions: "Explique o prazo.", allowedTools: ["add_tag"] }],
  actionOptions: { tags: [], stageIds: ["st-1"] },
  handoff: { defaultDestination: { type: "department", id: "dep-1" }, message: "Vou transferir." },
} as never);

const ids = { organizationId: "org-1", agentId: "agent-1" };

type Alt = { path: string; op: "set" | "add" | "remove"; value?: unknown };
const suggestion = (id: string, alteracoes: Alt[]) => ({ id, titulo: id, gravidade: "media", aplicavel: true, alteracoes: alteracoes.map((a) => ({ ...a, before: null })) });

const reviewWith = (suggestions: unknown[]) => {
  mocks.reviewRow = { id: "run-1", status: "done", params: {}, result: { suggestions }, createdAt: new Date() };
};
const proposalWith = (alteracoes: Alt[]) => {
  mocks.proposalRow = { id: "p-1", sessionId: "s-1", kind: "approach", title: "x", status: "open", payload: { alteracoes }, createdAt: new Date() };
};
const reviewWrites = () => mocks.exec.filter((e) => e.sql.includes(`UPDATE "ai_v2_config_reviews"`));
const proposalMarks = () => mocks.exec.filter((e) => e.sql.includes(`UPDATE "ai_v2_listen_proposals"`));

describe("portas de aplicação de sugestão automática (E0.7d)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.exec.length = 0;
    mocks.getV2Agent.mockResolvedValue({ draftConfig: config, publishedConfig: config });
  });

  describe("aplicar revisão", () => {
    it("sugestão já marcada como aplicável (antes desta mudança) que toca guarda: não grava nada", async () => {
      reviewWith([
        suggestion("S01", [{ path: "groundingCheck", op: "set", value: "rules" }]),
        suggestion("S02", [{ path: "actionOptions.stageIds", op: "remove", value: "st-1" }]),
        suggestion("S03", [{ path: "themes[id=t1]", op: "set", value: { ...config.themes[0], allowedTools: ["create_deal"] } }]),
      ]);
      const r = await applyReviewSuggestions({ ...ids, runId: "run-1", suggestionIds: ["S01", "S02", "S03"] });
      expect(r.applied).toEqual([]);
      expect(r.failed.map((f) => f.id)).toEqual(["S01", "S02", "S03"]);
      for (const f of r.failed) expect(f.erro).toMatch(/protegido/);
      expect(r.failed.map((f) => f.protegidos)).toEqual([["groundingCheck"], ["actionOptions.stageIds"], ["themes[id=t1].allowedTools"]]);
      expect(r.failed[2].erro).toContain("themes[id=t1].allowedTools");
      expect(mocks.saveDraft).not.toHaveBeenCalled();
      expect(reviewWrites()).toHaveLength(0);
    });

    it("falha fechada: caminho inválido, item inexistente e operação desconhecida não gravam", async () => {
      reviewWith([
        suggestion("S01", [{ path: "themes..when", op: "add", value: "x" }]),
        suggestion("S02", [{ path: "themes[id=zz].when", op: "add", value: "x" }]),
        suggestion("S03", [{ path: "themes[id=t1].when", op: "trocar" as never, value: "x" }]),
        suggestion("S04", [{ path: "__proto__.x", op: "set", value: 1 }]),
      ]);
      const r = await applyReviewSuggestions({ ...ids, runId: "run-1", suggestionIds: ["S01", "S02", "S03", "S04"] });
      expect(r.applied).toEqual([]);
      expect(r.failed).toHaveLength(4);
      expect(mocks.saveDraft).not.toHaveBeenCalled();
      expect(reviewWrites()).toHaveLength(0);
    });

    it("mistura: só a livre entra; o rascunho gravado não tem a protegida", async () => {
      reviewWith([
        suggestion("S01", [{ path: "themes[id=t1].when", op: "add", value: "entrega" }]),
        suggestion("S02", [{ path: "allowedDomains", op: "add", value: "exemplo.test" }]),
      ]);
      const r = await applyReviewSuggestions({ ...ids, runId: "run-1", suggestionIds: ["S01", "S02"] });
      expect(r.applied).toEqual(["S01"]);
      expect(r.failed).toEqual([expect.objectContaining({ id: "S02", erro: expect.stringMatching(/protegido/) })]);
      expect(mocks.saveDraft).toHaveBeenCalledTimes(1);
      const saved = (mocks.saveDraft.mock.calls[0][2] as { config: Record<string, unknown> }).config;
      expect((saved.themes as Array<{ when: string[] }>)[0].when).toContain("entrega");
      expect(saved.allowedDomains).toEqual([]);
      expect(saved.groundingCheck).toBe("model");
    });
  });

  describe("aplicar proposta da escuta", () => {
    it("toca guarda (direto ou pelo pai): não grava o rascunho; a proposta fica aberta e devolve os campos protegidos", async () => {
      for (const alt of [
        { path: "costCap", op: "set" as const, value: { maxUsdPerDay: 999, maxUsdPerMonth: 9999 } },
        { path: "enabledTools", op: "add" as const, value: "move_stage" },
        { path: "themes", op: "set" as const, value: [{ ...config.themes[0], productPolicy: { enabled: true, maxItems: 3 } }] },
      ]) {
        mocks.exec.length = 0;
        proposalWith([alt]);
        const r = await applyListenProposal({ ...ids, proposalId: "p-1", userId: "u-1" });
        expect(r.applied, alt.path).toBe(false);
        expect(r.error, alt.path).toMatch(/protegido/);
        expect(r.error, alt.path).toMatch(/edição manual.*publicação/);
        expect(r.protegidos?.length, alt.path).toBe(1);
        // Não vira "stale" (sumiria da lista): fica aberta para a tela marcar.
        expect(proposalMarks(), alt.path).toHaveLength(0);
      }
      expect(mocks.saveDraft).not.toHaveBeenCalled();
    });

    it("caminho inválido: não grava; livre: grava", async () => {
      proposalWith([{ path: "themes[id=zz].when", op: "add", value: "x" }]);
      expect(await applyListenProposal({ ...ids, proposalId: "p-1", userId: "u-1" })).toMatchObject({ applied: false });
      expect(proposalMarks().at(-1)?.params[1]).toBe("stale");
      expect(mocks.saveDraft).not.toHaveBeenCalled();

      proposalWith([{ path: "tone", op: "set", value: "Direto" }]);
      expect(await applyListenProposal({ ...ids, proposalId: "p-1", userId: "u-1" })).toEqual({ applied: true });
      expect(mocks.saveDraft).toHaveBeenCalledTimes(1);
    });
  });
});

describe("leitura da escuta marca os campos protegidos (E0.7d)", () => {
  it("markProtectedProposal: só proposta aberta com alteração; livre fica sem marca", async () => {
    const { markProtectedProposal } = await import("../listen");
    const base = { id: "p", sessionId: "s", kind: "approach", title: "x", summary: "", occurrences: 1, sampleCount: 1, evidence: [], error: null, statusAt: null, appliedRef: null, createdAt: "" } as const;
    const open = (alteracoes: Alt[], status: "open" | "applied" = "open") => ({ ...base, status, payload: { alteracoes: alteracoes.map((a) => ({ ...a, before: null })) } }) as never;
    expect(markProtectedProposal(open([{ path: "enabledTools", op: "add", value: "move_stage" }]), config).protegidos).toEqual(["enabledTools"]);
    expect(markProtectedProposal(open([{ path: "tone", op: "set", value: "Direto" }]), config).protegidos).toBeUndefined();
    expect(markProtectedProposal(open([{ path: "enabledTools", op: "add", value: "x" }], "applied"), config).protegidos).toBeUndefined();
  });
});
