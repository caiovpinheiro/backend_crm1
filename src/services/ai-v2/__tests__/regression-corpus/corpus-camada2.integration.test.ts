/**
 * Corpus de regressão, camada 2: integração com componentes reais (E1.0).
 *
 * Repete casos da camada 1 contra um Postgres **local e temporário**, com o
 * Prisma real (escopo por organização incluído), o estado da conversa, o
 * resumo anterior, o teto de custo e a resolução de destino entre agentes
 * rodando de verdade. O turno roda dentro de `withSystemContext`, como no
 * worker. O registro de decisão precisa ser igual à referência da camada 1:
 * isso também prova que o banco em memória da camada 1 se comporta como o
 * real nos caminhos exercitados.
 *
 * Continua simulado (e por isso não conta como integração): o modelo
 * (roteirizado), o envio ao canal, o executor de ações, a distribuição, a
 * escrita do resumo, a continuação do turno no agente de destino, a fila e o
 * carregamento do cadastro (`loadV2Context`).
 *
 * Só roda com `CORPUS_PG_URL` apontando para localhost; sem ela, é pulado.
 * Exemplo de banco temporário:
 *   createdb crm_e10_corpus_test
 *   DATABASE_URL=postgresql://localhost:5432/crm_e10_corpus_test npx prisma db push --skip-generate
 *   CORPUS_PG_URL=postgresql://localhost:5432/crm_e10_corpus_test npx vitest run src/services/ai-v2/__tests__/regression-corpus/corpus-camada2.integration.test.ts
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assertDeclared } from "./assertions";
import { diffValues } from "./compare";
import { REAL_COMPONENTS_TODAY, corpusCaseSchema, layer2CaseSchema, type CorpusCase, type DecisionRecord, type Layer2Case } from "./contract";

// --- banco: só localhost --------------------------------------------------

function isLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}
const PG_URL = process.env.CORPUS_PG_URL;
const LOCAL = isLocalPostgres(PG_URL);
// O Prisma lê DATABASE_URL ao ser carregado (import dinâmico, mais abaixo).
if (LOCAL) process.env.DATABASE_URL = PG_URL;

// --- bordas: as mesmas da camada 1, menos o banco, o contexto e o resolvedor de agente

vi.mock("@/services/ai/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai/provider")>()),
  ...(await import("./harness")).providerMock,
}));

vi.mock("../../trace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../trace")>();
  const h = await import("./harness");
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

vi.mock("../../context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../context")>()),
  ...(await import("./harness")).contextMock,
}));
vi.mock("../../actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../actions")>()),
  ...(await import("./harness")).actionsMock,
}));
vi.mock("../../handoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../handoff")>()),
  ...(await import("./harness")).handoffMock,
}));
vi.mock("../../summary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../summary")>()),
  ...(await import("./harness")).summaryMock,
}));
vi.mock("../../log", async () => (await import("./harness")).logMock);
vi.mock("../../automation-bridge", () => ({
  loadV2AutomationBridge: vi.fn(async () => ({ variables: {} })),
  mapAutomationVariables: vi.fn(() => ({})),
  continueV2AutomationOnClose: vi.fn(async () => undefined),
}));
vi.mock("../../media-turn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../media-turn")>()),
  enrichTurnWithMedia: vi.fn(async (args: { userMessage: string }) => ({ userMessage: args.userMessage, understood: 0, failed: 0 })),
}));
vi.mock("../../ensure-schema", () => ({ ensureV2AgentSchema: vi.fn(async () => undefined) }));
vi.mock("../../agenda-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agenda-store")>()),
  cancelOpenScheduledSends: vi.fn(async () => 0),
}));
vi.mock("../../tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tools")>()),
  ...(await import("./harness")).toolsMock,
}));
vi.mock("../../material-attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../material-attachments")>()),
  attachmentsForDocs: vi.fn(async () => []),
}));
vi.mock("../../product-card", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../product-card")>()),
  buildV2ProductCard: vi.fn(async () => null),
}));
vi.mock("@/services/deals", async () => (await import("./harness")).dealsMock);
vi.mock("@/services/distribution", async () => (await import("./harness")).distributionMock);
vi.mock("@/services/conversations", async () => (await import("./harness")).conversationsMock);
vi.mock("@/services/ai/attendance-gate", async () => (await import("./harness")).attendanceMock);
vi.mock("@/services/ai/agent-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai/agent-key")>()),
  getAgentApiKey: vi.fn(async () => "chave-corpus"),
  getAgentChatKey: vi.fn(async () => "chave-corpus"),
  tryGetAgentApiKey: vi.fn(async () => "chave-corpus"),
  tryGetAgentAnthropicKey: vi.fn(async () => null),
}));
vi.mock("@/lib/org-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-settings")>()),
  getOrgSetting: vi.fn(async () => null),
  getOrgSettingBool: vi.fn(async (_key: string, fallback: boolean) => fallback),
  getOrgSettingBoolFresh: vi.fn(async (_key: string, fallback: boolean) => fallback),
}));

// --- casos ------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));

function jsonUnder(dir: string): string[] {
  return readdirSync(join(HERE, dir), { recursive: true }).map(String).filter((f) => f.endsWith(".json")).sort().map((f) => join(HERE, dir, f));
}

const LAYER1 = new Map<string, CorpusCase>(jsonUnder("cases").map((f) => {
  const c = corpusCaseSchema.parse(JSON.parse(readFileSync(f, "utf8")));
  return [c.id, c];
}));
const LAYER2: Layer2Case[] = jsonUnder("camada2/cases").map((f) => layer2CaseSchema.parse(JSON.parse(readFileSync(f, "utf8"))));

/** O Postgres não grava a lista de escritas; o resto do registro precisa bater. */
const IGNORED_PATHS = ["effects.dbWrites"];

describe("corpus camada 2: contrato dos casos (sempre roda)", () => {
  it("todo caso da camada 2 repete um caso existente da camada 1, da mesma operação", () => {
    for (const c of LAYER2) {
      const base = LAYER1.get(c.replays);
      expect(base, `${c.id}: replays ${c.replays} não existe`).toBeDefined();
      expect(base?.operation, `${c.id}: operação diferente da do caso repetido`).toBe(c.operation);
    }
  });

  it("componente simulado não conta: todo componente declarado roda de verdade hoje", () => {
    for (const c of LAYER2) {
      for (const comp of c.components) expect(REAL_COMPONENTS_TODAY, `${c.id}: componente ${comp} ainda é simulado na camada 2`).toContain(comp);
    }
  });
});

describe.skipIf(!LOCAL)("corpus camada 2: Postgres local temporário", () => {
  let processV2Turn: typeof import("../../engine").processV2Turn;
  let backend: Awaited<ReturnType<typeof import("./pg-backend")["postgresBackend"]>>;
  let withSystemContext: typeof import("@/lib/webhook-context").withSystemContext;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { prismaBase } = await import("@/lib/prisma-base");
    backend = (await import("./pg-backend")).postgresBackend(prismaBase as never);
    withSystemContext = (await import("@/lib/webhook-context")).withSystemContext;
    processV2Turn = (await import("../../engine")).processV2Turn;
  }, 60_000);

  afterAll(async () => {
    vi.useRealTimers();
    if (process.env.CORPUS_PG_KEEP !== "1") await backend?.cleanup();
  });

  for (const c2 of LAYER2) {
    it(`${c2.operation} › ${c2.id}: ${c2.title} [${c2.components.join(", ")}]`, async () => {
      const base = LAYER1.get(c2.replays)!;
      const golden = JSON.parse(readFileSync(join(HERE, "golden", `${base.id}.json`), "utf8")) as DecisionRecord[];
      const { runCase } = await import("./harness");
      const runs = await runCase(base, processV2Turn, {
        backend,
        wrapTurn: (orgId, fn) => withSystemContext(orgId, fn),
      });
      runs.forEach((r, i) => {
        const where = `${c2.id} turno ${i + 1}`;
        expect(r.record.unscriptedCalls, `${where}: chamada ao modelo sem roteiro`).toEqual([]);
        assertDeclared(r.record, base.turns[i].expect, where);
      });
      const allowed = new Set([...IGNORED_PATHS, ...c2.allowedDifferences.map((d) => d.path)]);
      const diffs = runs.flatMap((r, i) =>
        diffValues(golden[i] ?? null, r.record).filter((d) => !allowed.has(d.path)).map((d) => `turno ${i + 1} › ${d.path}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`),
      );
      expect(diffs, `${c2.id}: o Postgres decidiu diferente do banco em memória`).toEqual([]);
    }, 60_000);
  }
});
