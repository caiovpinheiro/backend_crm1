/**
 * Corpus de regressão determinística do motor de agentes (E1.0).
 *
 * Para cada caso em `cases/`, roda `processV2Turn` de verdade com o modelo
 * roteirizado e compara:
 * 1. as asserções declaradas no caso (`expect` de cada turno);
 * 2. o registro de decisão inteiro com a referência em `golden/`.
 *
 * Diferença na referência só passa se estiver em `expected-diffs.json`, com
 * motivo. `CORPUS_UPDATE=1` regrava a referência (ver README).
 * `CORPUS_REPORT=<arquivo>` grava o relatório de diferenças em disco.
 *
 * Os `vi.mock` abaixo são a única troca: o motor não tem gancho de teste.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assertDeclared } from "./assertions";
import { classifyCaseDiffs, formatReport, type ExpectedDiff, type FieldDiff } from "./compare";
import { OPERATIONS, PLAN_OPERATIONS, corpusCaseSchema, type CorpusCase, type DecisionRecord, type TurnExpect } from "./contract";

// --- troca das bordas do motor ---------------------------------------------

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("./harness")).session.db.client }));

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

// O resolvedor de agente roda de verdade: ele lê pelo `prismaBase`, que
// também aponta para o banco em memória.
vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: (await import("./harness")).session.db.client,
  isPgPoolTimeoutError: () => false,
  withPgPoolRetry: <T,>(fn: () => Promise<T>) => fn(),
}));

// Observabilidade best-effort: não faz parte do contrato do corpus.
vi.mock("../../inbound-skip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../inbound-skip")>()),
  recordAiInboundSkip: () => undefined,
}));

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

// O teto de custo (cost-guard) roda de verdade: soma o uso sintético do caso
// (`priorUsage`) no banco em memória.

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

vi.mock("@/lib/request-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/request-context")>()),
  getOrgIdOrNull: vi.fn(() => "org-corpus"),
}));

// --- carga do corpus --------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_DIR = join(HERE, "cases");
const GOLDEN_DIR = join(HERE, "golden");
const EXPECTED_FILE = join(HERE, "expected-diffs.json");
const UPDATE = process.env.CORPUS_UPDATE === "1";

function loadCases(): CorpusCase[] {
  const files = readdirSync(CASES_DIR, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".json"))
    .sort();
  return files.map((f) => {
    const raw = JSON.parse(readFileSync(join(CASES_DIR, f), "utf8"));
    const parsed = corpusCaseSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Caso inválido ${f}: ${parsed.error.message}`);
    if (!f.startsWith(`${parsed.data.operation}/`)) throw new Error(`Caso ${f} fora da pasta da operação ${parsed.data.operation}`);
    if (!f.endsWith(`${parsed.data.id}.json`)) throw new Error(`Arquivo ${f} não tem o nome do id ${parsed.data.id}`);
    return parsed.data;
  });
}

function readGolden(id: string): DecisionRecord[] | null {
  const file = join(GOLDEN_DIR, `${id}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as DecisionRecord[]) : null;
}

function readExpected(): ExpectedDiff[] {
  if (!existsSync(EXPECTED_FILE)) return [];
  const parsed = JSON.parse(readFileSync(EXPECTED_FILE, "utf8")) as { diffs?: ExpectedDiff[] };
  return parsed.diffs ?? [];
}

const CASES = loadCases();
const EXPECTED = readExpected();
const allDiffs: FieldDiff[] = [];
const usedEntries = new Set<ExpectedDiff>();
/** Registros da primeira execução, para a prova de determinismo. */
const firstRun = new Map<string, DecisionRecord[]>();
let totalTurns = 0;
let startedAt = 0;
/** Asserções reservadas (aguardam campos da E1.4): contadas, não avaliadas. */
let reservedCount = 0;
/** Sentinela de rede: um mock que falhasse deixaria o motor chamar a internet. */
const networkCalls: string[] = [];

// --- asserções declaradas ---------------------------------------------------

// --- execução ---------------------------------------------------------------

describe("corpus de regressão determinística (E1.0)", () => {
  let processV2Turn: typeof import("../../engine").processV2Turn;

  beforeAll(async () => {
    startedAt = performance.now();
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      networkCalls.push(String(url));
      throw new Error("corpus: rede bloqueada");
    }));
    vi.useFakeTimers({ toFake: ["Date"] });
    processV2Turn = (await import("../../engine")).processV2Turn;
    // Aquecimento: inicializações que rodam uma vez por processo (ex.:
    // `ensureWhatsappFlowHiddenAtColumn`, DDL pelo prismaBase) acontecem aqui,
    // fora do registro. Sem isso, o primeiro caso da execução registrava uma
    // escrita a mais e o registro dependia da ordem dos casos.
    const warm = CASES.find((c) => c.operation === "comercial") ?? CASES[0];
    if (warm) await (await import("./harness")).runCase(warm, processV2Turn);
  }, 60_000);

  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    const stale = UPDATE ? [] : EXPECTED.filter((e) => !usedEntries.has(e));
    const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
    const report = `${formatReport({ diffs: allDiffs, totalCases: CASES.length, totalTurns, staleEntries: stale })}\nAsserções reservadas (aguardam a E1.4, não avaliadas): ${reservedCount}.\nTempo do corpus: ${seconds} s.`;
    if (allDiffs.length > 0 || stale.length > 0 || process.env.CORPUS_REPORT) process.stdout.write(`\n${report}\n\n`);
    if (process.env.CORPUS_REPORT) writeFileSync(process.env.CORPUS_REPORT, `${report}\n`);
    if (UPDATE) writeFileSync(EXPECTED_FILE, `${JSON.stringify({ diffs: [] }, null, 2)}\n`);
  });

  it("o que o caso diz cobrir está declarado, não só gravado na referência", () => {
    // Prefixo de "covers" → asserção que algum turno precisa declarar. Assim
    // a regravação da referência não muda, calada, a decisão que o caso existe
    // para proteger.
    const REQUIRED: Array<[string, (e: TurnExpect) => boolean]> = [
      ["transferencia:", (e) => e.handoff !== undefined && e.handoff !== false],
      ["acao:", (e) => !!e.executedActions || !!e.discardedActions],
      ["ferramenta:", (e) => !!e.tools || !!e.offeredTools],
      ["assunto:", (e) => e.themeId !== undefined],
      ["regra:", (e) => e.appliedRuleId !== undefined],
      ["envio:", (e) => e.owner !== undefined || e.handoff !== undefined],
      ["guarda:", (e) => !!e.guards || !!e.steps || !!e.modelCalls || e.closed !== undefined],
      ["etapa:", (e) => e.stage !== undefined],
      ["acolhimento:", (e) => !!e.onboardingCompleted || (e.handoff !== undefined && e.handoff !== false)],
      ["venda:", (e) => !!e.reserved || !!e.collectedKeys || !!e.executedActions || !!e.guards || (e.handoff !== undefined && e.handoff !== false)],
      ["memoria:", (e) => !!e.collectedKeys || !!e.promptSections],
      ["custo:", (e) => e.handoff !== undefined || !!e.modelCalls],
      ["cadeia:", (e) => (e.handoff !== undefined && e.handoff !== false) || !!e.steps],
      ["propriedade:", (e) => !!e.handoffRouting],
      ["pesquisa:", (e) => !!e.executedActions],
      ["destino:", (e) => typeof e.handoff === "object" && !!e.handoff.destination],
    ];
    const missing: string[] = [];
    for (const c of CASES) {
      for (const cover of c.covers) {
        const rule = REQUIRED.find(([prefix]) => cover.startsWith(prefix));
        if (rule && !c.turns.some((t) => rule[1](t.expect))) missing.push(`${c.id}: ${cover}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("o corpus cobre as cinco operações do plano (trilha A) e o comercial (trilha B)", () => {
    const ops = new Set(CASES.map((c) => c.operation));
    for (const op of PLAN_OPERATIONS) expect(ops.has(op), `operação do plano sem caso: ${op}`).toBe(true);
    expect(ops.has("comercial"), "trilha B (comercial) sem caso").toBe(true);
    // Toda operação do contrato (inclusive as acrescentadas depois do plano E1.0) tem caso.
    for (const op of OPERATIONS) expect(ops.has(op), `operação sem caso: ${op}`).toBe(true);
    expect(new Set(CASES.map((c) => c.id)).size, "ids repetidos").toBe(CASES.length);
  });

  for (const c of CASES) {
    it(`${c.operation} › ${c.id}: ${c.title}`, async () => {
      const runs = await (await import("./harness")).runCase(c, processV2Turn);
      totalTurns += runs.length;
      const records = runs.map((r) => r.record);
      firstRun.set(c.id, records);
      if (process.env.CORPUS_DEBUG && c.id.includes(process.env.CORPUS_DEBUG)) {
        process.stdout.write(`${JSON.stringify(runs.map((r) => ({ record: r.record, leftovers: r.leftovers, trace: r.trace.map((t) => `${t.step}: ${t.detail}`) })), null, 2)}\n`);
      }

      // A comparação com a referência vem antes das asserções: mesmo quando
      // uma asserção declarada reprova, o relatório lista a diferença.
      const { diffs, usedEntries: used } = UPDATE
        ? { diffs: [] as FieldDiff[], usedEntries: new Set<ExpectedDiff>() }
        : classifyCaseDiffs({
            caseId: c.id,
            operation: c.operation,
            agent: c.agent,
            golden: readGolden(c.id),
            actual: records,
            expected: EXPECTED,
          });
      allDiffs.push(...diffs);
      used.forEach((e) => usedEntries.add(e));

      runs.forEach((r, i) => {
        const where = `${c.id} turno ${i + 1}`;
        expect(r.record.unscriptedCalls, `${where}: chamada ao modelo sem roteiro`).toEqual([]);
        expect(r.leftovers, `${where}: respostas roteirizadas que o motor não pediu`).toEqual([]);
        // O roteiro só pode usar ferramenta que o motor ofereceu ao modelo:
        // senão o caso testa uma conversa impossível.
        const notOffered = r.record.tools.filter((t) => !(r.record.offeredTools ?? []).includes(t));
        expect(notOffered, `${where}: roteiro usa ferramenta que o motor não ofereceu`).toEqual([]);
        reservedCount += assertDeclared(r.record, c.turns[i].expect, where);
      });

      if (UPDATE) {
        // Só chega aqui com as asserções declaradas verdes: a referência
        // nunca grava um registro que contradiz o contrato do caso.
        mkdirSync(GOLDEN_DIR, { recursive: true });
        writeFileSync(join(GOLDEN_DIR, `${c.id}.json`), `${JSON.stringify(records, null, 2)}\n`);
        return;
      }
      const unexpected = diffs.filter((d) => d.classification === "inesperada");
      expect(unexpected.map((d) => `${d.path}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`), `${c.id}: diferença inesperada contra a referência`).toEqual([]);
    }, 30_000);
  }

  it("determinismo: rodar de novo, em ordem inversa, dá registros idênticos", async () => {
    const { runCase } = await import("./harness");
    for (const c of [...CASES].reverse()) {
      if (!firstRun.has(c.id)) continue;
      const again = (await runCase(c, processV2Turn)).map((r) => r.record);
      expect(again, `${c.id}: registro mudou entre execuções`).toEqual(firstRun.get(c.id));
    }
  }, 60_000);

  it("nenhuma chamada de rede durante o corpus", () => {
    expect(networkCalls).toEqual([]);
  });

  it("expected-diffs.json só traz entradas que cobrem alguma diferença", () => {
    if (UPDATE) return;
    const known = new Set(CASES.map((c) => c.id));
    for (const e of EXPECTED) {
      expect(known.has(e.case), `expected-diffs: caso desconhecido ${e.case}`).toBe(true);
      expect(e.reason?.trim().length ?? 0, `expected-diffs: ${e.case} › ${e.path} sem motivo`).toBeGreaterThan(0);
      expect(e.path !== "*" && !!e.path, `expected-diffs: ${e.case} usa caminho "*"; declare cada campo`).toBe(true);
      expect(usedEntries.has(e), `expected-diffs: ${e.case} › ${e.path} não cobre nenhuma diferença (remova)`).toBe(true);
    }
  });
});
