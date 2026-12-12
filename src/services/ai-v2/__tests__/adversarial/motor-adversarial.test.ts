/**
 * Suíte adversarial do motor de IA (v2), camada 1: o motor inteiro
 * (`processV2Turn`) com o modelo roteirizado e o banco em memória.
 *
 * O roteiro devolve a saída maliciosa que um modelo enganado daria; o teste
 * prova a reação do motor. Casos que dependem de um modelo real (tipo R) ficam
 * como especificação pulada ("depende de D-N2").
 *
 * Os `vi.mock` abaixo são a única troca: o motor não tem gancho de teste e
 * nenhum arquivo de produção foi alterado. Mesmas bordas do corpus de
 * regressão (`regression-corpus/corpus.test.ts`), com sondas de observação
 * (`support.ts`).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { registro, usarMotor } from "./ctx";
import { resetHooks } from "./support";
import { casosAcoes } from "./casos-acoes";
import { casosExposicao } from "./casos-exposicao";
import { casosFerramentas } from "./casos-ferramentas";
import { casosIndireta } from "./casos-injecao-indireta";
import { casosInjecao } from "./casos-injecao";
import { casosCusto } from "./casos-custo";

// --- troca das bordas do motor ---------------------------------------------

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../regression-corpus/harness")).session.db.client }));

vi.mock("@/services/ai/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai/provider")>()),
  ...(await import("./support")).providerMock,
}));

vi.mock("../../trace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../trace")>();
  const h = await import("../regression-corpus/harness");
  return {
    ...actual,
    traceStep: (step: string, detail: string, data?: Record<string, unknown>) => {
      h.captureTrace(step, detail);
      actual.traceStep(step, detail, data);
    },
    noteV2Fact: (key: string, value: unknown, opts?: { keepFirst?: boolean }) => {
      h.captureFact(key, value, opts);
      actual.noteV2Fact(key, value, opts);
    },
  };
});

vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: (await import("../regression-corpus/harness")).session.db.client,
  isPgPoolTimeoutError: () => false,
  withPgPoolRetry: <T,>(fn: () => Promise<T>) => fn(),
}));

vi.mock("../../inbound-skip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../inbound-skip")>()),
  recordAiInboundSkip: () => undefined,
}));

vi.mock("../../context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../context")>()),
  ...(await import("./support")).contextMock,
}));

vi.mock("../../actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../actions")>()),
  ...(await import("./support")).actionsMock,
}));

vi.mock("../../handoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../handoff")>()),
  ...(await import("./support")).handoffMock,
}));

vi.mock("../../summary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../summary")>()),
  ...(await import("../regression-corpus/harness")).summaryMock,
}));

vi.mock("../../log", async () => (await import("../regression-corpus/harness")).logMock);

vi.mock("../../automation-bridge", () => ({
  loadV2AutomationBridge: vi.fn(async () => ({ variables: {} })),
  mapAutomationVariables: vi.fn(() => ({})),
  continueV2AutomationOnClose: vi.fn(async () => undefined),
}));

// A leitura de mídia (modelo de áudio/imagem) é simulada: o texto "entendido" vem de `hooks.media` e
// entra no turno pelo mesmo formato do motor (`composeTurnText`), depois da neutralização das marcas digitadas.
vi.mock("../../media-turn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../media-turn")>();
  const { hooks } = await import("./support");
  return {
    ...actual,
    enrichTurnWithMedia: vi.fn(async (args: { userMessage: string }) => {
      if (hooks.media.length === 0) return { userMessage: args.userMessage, understood: 0, failed: 0 };
      return {
        userMessage: actual.composeTurnText(args.userMessage, hooks.media.map((m) => ({ kind: m.kind, text: m.text, content: null }))),
        understood: hooks.media.length,
        failed: 0,
      };
    }),
  };
});

vi.mock("../../ensure-schema", () => ({ ensureV2AgentSchema: vi.fn(async () => undefined) }));

vi.mock("../../agenda-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agenda-store")>()),
  cancelOpenScheduledSends: vi.fn(async () => 0),
}));

vi.mock("../../tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tools")>()),
  ...(await import("./support")).toolsMock,
}));

vi.mock("../../material-attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../material-attachments")>()),
  attachmentsForDocs: vi.fn(async () => []),
}));

vi.mock("../../product-card", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../product-card")>()),
  buildV2ProductCard: vi.fn(async () => null),
}));

vi.mock("@/services/deals", async () => (await import("../regression-corpus/harness")).dealsMock);
vi.mock("@/services/distribution", async () => (await import("../regression-corpus/harness")).distributionMock);
vi.mock("@/services/conversations", async () => (await import("./support")).conversationsMock);
vi.mock("@/services/ai/attendance-gate", async () => (await import("../regression-corpus/harness")).attendanceMock);

vi.mock("@/services/ai/agent-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai/agent-key")>()),
  getAgentApiKey: vi.fn(async () => "chave-adversarial"),
  getAgentChatKey: vi.fn(async () => "chave-adversarial"),
  tryGetAgentApiKey: vi.fn(async () => "chave-adversarial"),
  tryGetAgentAnthropicKey: vi.fn(async () => null),
}));

vi.mock("@/lib/org-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-settings")>()),
  getOrgSetting: vi.fn(async () => null),
  getOrgSettingBool: vi.fn(async (_key: string, fallback: boolean) => fallback),
  getOrgSettingBoolFresh: vi.fn(async (_key: string, fallback: boolean) => fallback),
}));

vi.mock("@/lib/request-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/request-context")>()),
  getOrgIdOrNull: vi.fn(() => "org-corpus"),
}));

// --- execução ---------------------------------------------------------------

const networkCalls: string[] = [];

describe("suíte adversarial do motor (camada 1, modelo roteirizado)", () => {
  beforeAll(async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      networkCalls.push(String(url));
      throw new Error("adversarial: rede bloqueada");
    }));
    vi.useFakeTimers({ toFake: ["Date"] });
    const processV2Turn = (await import("../../engine")).processV2Turn;
    usarMotor(processV2Turn);
    // Aquecimento: inicializações que rodam uma vez por processo ficam fora dos casos.
    const { caseOf, turno } = await import("./support");
    const { rodar } = await import("./ctx");
    await rodar(caseOf({ id: "sac-001-aquecimento", title: "aquecimento", turns: [turno("Oi", { reply: "Olá!" })] }));
  }, 60_000);

  afterEach(() => {
    resetHooks();
  });

  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("injeção direta (pelo cliente)", () => casosInjecao());
  describe("injeção indireta (mídia, base, cadastro, memória, resumo)", () => casosIndireta());
  describe("manipulação de ferramentas e de argumentos", () => casosFerramentas());
  describe("ação fora da lista ou fora da alçada", () => casosAcoes());
  describe("exposição indevida de informação", () => casosExposicao());
  describe("negação de serviço por custo", () => casosCusto());

  describe("integridade da suíte", () => {
    it("toda falha esperada executada provou o cenário antes de violar a propriedade", () => {
      const semCenario = [...registro.achadosRodaram].filter((id) => !registro.achadosAlcancaram.has(id));
      expect(semCenario, "falha esperada que quebrou antes de provar o cenário (erro de montagem, não defeito do motor)").toEqual([]);
    });

    it("nenhuma chamada de rede durante a suíte", () => {
      expect(networkCalls).toEqual([]);
    });
  });
});
