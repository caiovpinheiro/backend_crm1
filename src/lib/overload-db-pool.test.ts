/**
 * Sinal do banco da proteção de sobrecarga (`overload-guard.ts`): a fila de
 * espera por conexão do pool (`waitingCount`). Cobre a transição pura, o
 * amostrador com leitor e relógio falsos, a leitura do pool registrado, o
 * modo só-medir (padrão) contra o modo recusar (`OVERLOAD_DB_POOL_ENFORCE=1`),
 * a ordem de recusa por nível, o aquecimento, `OVERLOAD_P99_MS=0` e o caso
 * do incidente: pool ocupado com o event loop normal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logSpies = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ ...logSpies, error: vi.fn(), debug: vi.fn() }),
}));

import { classifyApiRequest } from "@/lib/api-cost-class";
import { enforceApiCostLimits, resetApiCostLimitForTests } from "@/lib/api-cost-limit";
import { readDbPoolWaiting, registerDbPool } from "@/lib/db-pool-metrics";
import { registry, renderMetrics } from "@/lib/metrics";
import {
  DbPoolSignal,
  OverloadGuard,
  checkOverload,
  getDbPoolConfig,
  getDbPoolSnapshot,
  getEffectiveOverloadLevel,
  getOverloadConfig,
  nextDbPoolState,
  setOverloadGuardForTests,
  type DbPoolConfig,
} from "@/lib/overload-guard";

const ENV_KEYS = [
  "OVERLOAD_P99_MS",
  "OVERLOAD_WARMUP_MS",
  "OVERLOAD_DB_POOL_ENFORCE",
  "OVERLOAD_DB_POOL_WINDOW_MS",
  "OVERLOAD_DB_POOL_SAMPLE_MS",
  "OVERLOAD_DB_POOL_MIN_WAITING",
  "OVERLOAD_DB_POOL_ENTER_RATIO",
  "OVERLOAD_DB_POOL_RECOVER_RATIO",
] as const;
const savedEnv: Record<string, string | undefined> = {};

const CFG: DbPoolConfig = getDbPoolConfig({});
const SAMPLE = CFG.sampleMs; // 250 ms

let clock = 0;
let waiting = 0;
let p99 = 0;
let dbSignal: DbPoolSignal;
let guard: OverloadGuard;
let uptime = Number.POSITIVE_INFINITY;
const emitted: Array<Record<string, unknown>> = [];

/** Avança `seconds` em amostras de 250 ms com `waitingCount` fixo. */
function pool(seconds: number, count: number) {
  waiting = count;
  const steps = Math.round((seconds * 1000) / SAMPLE);
  for (let i = 0; i < steps; i++) {
    clock += SAMPLE;
    dbSignal.sample();
  }
  return dbSignal.snapshot();
}

/** Sobe o sinal até o nível 1 (6 s esperando) ou 2 (mais uma janela). */
function driveToLevel(level: 1 | 2) {
  pool(6, 3);
  expect(dbSignal.snapshot().level).toBe(1);
  if (level === 2) {
    pool(10, 3);
    expect(dbSignal.snapshot().level).toBe(2);
  }
}

function install(opts: { uptimeMs?: () => number } = {}) {
  dbSignal = new DbPoolSignal(
    () => waiting,
    () => clock,
    () => getDbPoolConfig(),
  );
  guard = new OverloadGuard(
    () => ({ p50Ms: p99 / 4, p99Ms: p99 }),
    () => clock,
    () => getOverloadConfig({}),
  );
  setOverloadGuardForTests(guard, { dbSignal, ...opts });
}

function call(method: string, path: string, hasCounts = false, hasSearch = false) {
  return enforceApiCostLimits({
    userId: "u1",
    organizationId: "org1",
    cls: classifyApiRequest({ method, path, hasCounts, hasSearch }),
    method,
    path,
  });
}

async function counter(name: string, labels: Record<string, string>): Promise<number> {
  const m = await registry.getSingleMetric(name)?.get();
  return (
    m?.values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))?.value ?? 0
  );
}
const dbRejections = (cls: string, mode: "measure" | "enforce") =>
  counter("crm_overload_db_pool_rejections_total", { class: cls, mode });

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  clock = 1_000_000;
  waiting = 0;
  p99 = 20;
  uptime = Number.POSITIVE_INFINITY;
  emitted.length = 0;
  logSpies.warn.mockClear();
  logSpies.info.mockClear();
  registerDbPool(null as never);
  install({ uptimeMs: () => uptime });
  guard.tick();
  resetApiCostLimitForTests({ redis: null, now: () => clock, emit: (o) => emitted.push(o) });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  setOverloadGuardForTests(null);
  resetApiCostLimitForTests();
  registerDbPool(null as never);
});

describe("configuração do sinal do banco", () => {
  it("padrões: amostra a cada 250 ms, janela de 10 s, entra com 60% da janela, sai abaixo de 20%, só mede", () => {
    expect(CFG).toEqual({
      enforce: false,
      sampleMs: 250,
      windowMs: 10_000,
      minWaiting: 1,
      enterRatio: 0.6,
      recoverRatio: 0.6 / 3,
    });
  });

  it("limites ajustáveis por env; valor inválido volta ao padrão", () => {
    expect(
      getDbPoolConfig({
        OVERLOAD_DB_POOL_ENFORCE: "1",
        OVERLOAD_DB_POOL_WINDOW_MS: "20000",
        OVERLOAD_DB_POOL_SAMPLE_MS: "500",
        OVERLOAD_DB_POOL_MIN_WAITING: "3",
        OVERLOAD_DB_POOL_ENTER_RATIO: "0.8",
        OVERLOAD_DB_POOL_RECOVER_RATIO: "0.1",
      }),
    ).toEqual({
      enforce: true,
      sampleMs: 500,
      windowMs: 20_000,
      minWaiting: 3,
      enterRatio: 0.8,
      recoverRatio: 0.1,
    });
    const bad = getDbPoolConfig({
      OVERLOAD_DB_POOL_ENTER_RATIO: "2",
      OVERLOAD_DB_POOL_RECOVER_RATIO: "0.9", // acima do limite de entrada
      OVERLOAD_DB_POOL_SAMPLE_MS: "1",
      OVERLOAD_DB_POOL_WINDOW_MS: "10",
      OVERLOAD_DB_POOL_MIN_WAITING: "0",
    });
    expect(bad).toMatchObject({ enterRatio: 0.6, minWaiting: 1, windowMs: 1_000, sampleMs: 50 });
    expect(bad.recoverRatio).toBeCloseTo(0.2);
  });

  it("só mede por padrão: ausente, 0, false e vazio não recusam; 1/true/on/yes recusam", () => {
    for (const v of [undefined, "", "0", "false", "off", "no", "talvez"]) {
      expect(getDbPoolConfig({ OVERLOAD_DB_POOL_ENFORCE: v }).enforce).toBe(false);
    }
    for (const v of ["1", "true", "on", "yes", " TRUE "]) {
      expect(getDbPoolConfig({ OVERLOAD_DB_POOL_ENFORCE: v }).enforce).toBe(true);
    }
  });
});

describe("transição pura (sem relógio nem pool)", () => {
  const at = (waitingRatio: number, now: number) => ({ waitingRatio, now });

  it("entra no 1 com a maior parte da janela esperando, sobe para o 2 só depois de mais uma janela inteira", () => {
    let s = nextDbPoolState({ level: 0, aboveSince: null }, at(0.6, 0), CFG);
    expect(s).toEqual({ level: 1, aboveSince: 0 });
    s = nextDbPoolState(s, at(0.9, 9_999), CFG);
    expect(s.level).toBe(1);
    s = nextDbPoolState(s, at(0.9, 10_000), CFG);
    expect(s.level).toBe(2);
  });

  it("pico isolado (< 60% da janela) não dispara", () => {
    expect(nextDbPoolState({ level: 0, aboveSince: null }, at(0.59, 0), CFG)).toEqual({
      level: 0,
      aboveSince: null,
    });
    expect(nextDbPoolState({ level: 0, aboveSince: null }, at(0.2, 0), CFG).level).toBe(0);
  });

  it("histerese: entre 20% e 60% o nível fica e a contagem recomeça; abaixo de 20% volta a 0", () => {
    let s = nextDbPoolState({ level: 1, aboveSince: 0 }, at(0.4, 5_000), CFG);
    expect(s).toEqual({ level: 1, aboveSince: null });
    // A contagem do nível 2 recomeça: 10 s depois do 1º retorno, não do começo.
    s = nextDbPoolState(s, at(0.7, 12_000), CFG);
    expect(s).toEqual({ level: 1, aboveSince: 12_000 });
    s = nextDbPoolState(s, at(0.7, 22_000), CFG);
    expect(s.level).toBe(2);
    s = nextDbPoolState(s, at(0.3, 23_000), CFG);
    expect(s.level).toBe(2); // faixa de histerese
    s = nextDbPoolState(s, at(0.19, 24_000), CFG);
    expect(s).toEqual({ level: 0, aboveSince: null });
  });

  it("o nível 2 não fica preso: depois de uma janela inteira entre 20% e 60% cai para o 1", () => {
    let s = nextDbPoolState({ level: 2, aboveSince: 0 }, at(0.25, 1_000), CFG);
    expect(s).toEqual({ level: 2, aboveSince: null, belowSince: 1_000 });
    s = nextDbPoolState(s, at(0.25, 10_999), CFG);
    expect(s.level).toBe(2); // falta 1 ms para a janela inteira
    s = nextDbPoolState(s, at(0.25, 11_000), CFG);
    expect(s).toEqual({ level: 1, aboveSince: null });
    // No nível 1 a faixa de histerese segura como sempre: só abaixo de 20% volta a 0.
    s = nextDbPoolState(s, at(0.25, 600_000), CFG);
    expect(s.level).toBe(1);
    s = nextDbPoolState(s, at(0.19, 601_000), CFG);
    expect(s).toEqual({ level: 0, aboveSince: null });
  });

  it("abaixo de 20% o nível 2 volta direto a 0, sem esperar a janela de descida", () => {
    let s = nextDbPoolState({ level: 2, aboveSince: 0 }, at(0.4, 1_000), CFG);
    expect(s.level).toBe(2);
    s = nextDbPoolState(s, at(0.1, 2_000), CFG);
    expect(s).toEqual({ level: 0, aboveSince: null });
  });

  it("o prazo da descida recomeça se a fração volta a 60%; descer ao 1 não devolve o 2 sem mais uma janela acima", () => {
    let s = nextDbPoolState({ level: 2, aboveSince: 0 }, at(0.4, 0), CFG);
    expect(s.belowSince).toBe(0);
    s = nextDbPoolState(s, at(0.7, 5_000), CFG); // voltou a ≥ 60%
    expect(s).toEqual({ level: 2, aboveSince: 5_000 });
    s = nextDbPoolState(s, at(0.4, 8_000), CFG);
    expect(s.belowSince).toBe(8_000);
    s = nextDbPoolState(s, at(0.4, 17_999), CFG);
    expect(s.level).toBe(2);
    s = nextDbPoolState(s, at(0.4, 18_000), CFG);
    expect(s).toEqual({ level: 1, aboveSince: null });
    // Subir de novo ao 2 exige mais uma janela inteira acima, como no começo.
    s = nextDbPoolState(s, at(0.8, 20_000), CFG);
    expect(s).toEqual({ level: 1, aboveSince: 20_000 });
    s = nextDbPoolState(s, at(0.8, 29_999), CFG);
    expect(s.level).toBe(1);
    s = nextDbPoolState(s, at(0.8, 30_000), CFG);
    expect(s.level).toBe(2);
  });
});

describe("amostrador (leitor e relógio falsos)", () => {
  it("sobe ao nível 1 com 6 s de espera, ao 2 com mais uma janela, e desce com histerese", () => {
    expect(pool(5.75, 3).level).toBe(0); // 23 de 40 amostras: 57%
    const one = pool(0.25, 3);
    expect(one.level).toBe(1); // 24 de 40: 60%
    expect(one.waitingRatio).toBeCloseTo(0.6);
    expect(pool(9.5, 3).level).toBe(1);
    expect(pool(0.5, 3).level).toBe(2);

    // Calmo: a fração cai 1/40 por amostra. Com 60% ainda é o nível 2; entre
    // 60% e 20% (histerese) o nível fica como está.
    expect(pool(4, 0).level).toBe(2); // 60%
    expect(pool(4, 0).level).toBe(2); // 20%: ainda não está ABAIXO de 20%
    expect(dbSignal.snapshot().waitingRatio).toBeCloseTo(0.2);
    expect(pool(0.25, 0).level).toBe(0); // 17,5%
    expect(dbSignal.snapshot().waitingRatio).toBeLessThan(0.2);
  });

  it("pico isolado não dispara: 2 s, 5,5 s e três picos de 1,5 s separados por calma", () => {
    expect(pool(2, 20).level).toBe(0);
    pool(10, 0);
    expect(pool(5.5, 20).level).toBe(0); // 55% < 60%
    pool(10, 0);
    for (let i = 0; i < 3; i++) {
      expect(pool(1.5, 20).level).toBe(0);
      pool(8.5, 0);
    }
    expect(dbSignal.snapshot().level).toBe(0);
    expect(logSpies.warn).not.toHaveBeenCalled();
  });

  it("o começo do processo não conta: a janela nasce vazia, 3 s esperando logo no início ainda é 0", () => {
    expect(pool(3, 5).level).toBe(0);
    expect(dbSignal.snapshot().waitingRatio).toBeCloseTo(0.3);
  });

  it("pool cheio SEM ninguém esperando é normal e não conta", () => {
    registerDbPool({ totalCount: 20, idleCount: 0, waitingCount: 0 });
    dbSignal = new DbPoolSignal(readDbPoolWaiting, () => clock, () => getDbPoolConfig());
    for (let i = 0; i < 80; i++) {
      clock += SAMPLE;
      dbSignal.sample();
    }
    expect(dbSignal.snapshot()).toEqual({ level: 0, waitingRatio: 0, waiting: 0 });
  });

  it("`OVERLOAD_DB_POOL_MIN_WAITING` exige gente suficiente esperando", () => {
    process.env.OVERLOAD_DB_POOL_MIN_WAITING = "3";
    expect(pool(10, 2).level).toBe(0);
    expect(pool(6, 3).level).toBe(1);
  });

  it("se o timer atrasa, a amostra vale pelo tempo que ficou para trás (fração proporcional ao tempo)", () => {
    waiting = 4;
    // A 1ª leitura vale 1 passo (ainda não há relógio anterior); as outras
    // valem 2 s = 8 passos cada. 3 leituras ainda não chegam a 60%; a 4ª
    // (1 + 8 + 8 + 8 = 25 de 40) chega — com 4 leituras, não com 24.
    for (let i = 0; i < 3; i++) {
      clock += 2_000;
      dbSignal.sample();
    }
    expect(dbSignal.snapshot().level).toBe(0);
    expect(dbSignal.snapshot().waitingRatio).toBeCloseTo(17 / 40);
    clock += 2_000;
    dbSignal.sample();
    expect(dbSignal.snapshot().level).toBe(1);
    expect(dbSignal.snapshot().waitingRatio).toBeCloseTo(25 / 40);
  });

  it("nível 2 não fica preso com uma conexão esperando em 25% das amostras: cai para o 1 e fica", () => {
    driveToLevel(2);
    const quarter = (seconds: number) => {
      for (let i = 0; i < seconds * 4; i++) {
        waiting = i % 4 === 0 ? 3 : 0; // 1 amostra em 4 com gente esperando
        clock += SAMPLE;
        dbSignal.sample();
      }
      return dbSignal.snapshot();
    };
    // A fração cai de 100% e passa de 60% para baixo na amostra 22 (≈5,5 s).
    expect(quarter(8).level).toBe(2); // ainda não deu uma janela abaixo de 60%
    expect(quarter(8).level).toBe(1); // deu: 2 → 1
    expect(dbSignal.snapshot().waitingRatio).toBeCloseTo(0.25);
    const desceu = logSpies.info.mock.calls.filter(
      ([payload]) => payload.from === 2 && payload.to === 1,
    );
    expect(desceu).toHaveLength(1);
    // 25% está entre 20% e 60%: o nível 1 fica (a histerese do 1 não mudou).
    expect(quarter(60).level).toBe(1);
  });

  it("uma leitura sozinha, atrasada 6 s ou mais, com gente esperando, não entra no nível 1", () => {
    for (const lateMs of [6_000, 10_000, 60_000, 3_600_000]) {
      clock += SAMPLE;
      waiting = 0;
      const sig = new DbPoolSignal(() => waiting, () => clock, () => getDbPoolConfig());
      sig.sample(); // a leitura anterior: janela vazia e calma
      clock += lateMs;
      waiting = 5;
      const one = sig.sample();
      expect(one.level, `atraso de ${lateMs} ms`).toBe(0);
      expect(one.waitingRatio, `atraso de ${lateMs} ms`).toBeLessThan(CFG.enterRatio);
      expect(one.waitingRatio).toBeCloseTo(23 / 40); // o teto: ceil(0,6 × 40) − 1 posições
      // Leituras seguintes, essas sim confirmam: uma janela com várias leituras chega.
      clock += SAMPLE;
      expect(sig.sample().level).toBe(1); // 24 de 40
    }
    expect(logSpies.warn).toHaveBeenCalledTimes(4); // só as 4 confirmações
  });

  it("o teto acompanha os limites configurados: com entrada em 0,3 uma leitura vale no máximo 11 de 40", () => {
    process.env.OVERLOAD_DB_POOL_ENTER_RATIO = "0.3";
    clock += SAMPLE;
    waiting = 0;
    dbSignal.sample();
    clock += 30_000;
    waiting = 5;
    const one = dbSignal.sample();
    expect(one.level).toBe(0);
    expect(one.waitingRatio).toBeCloseTo(11 / 40); // ceil(0,3 × 40) − 1
  });

  it("atraso grande SEM espera não apaga a espera real já medida", () => {
    pool(5, 3); // 20 amostras esperando: 50%, nível 0
    expect(dbSignal.snapshot().level).toBe(0);
    expect(dbSignal.snapshot().waitingRatio).toBeCloseTo(0.5);
    // O event loop travou 12 s (mais que a janela) e a próxima leitura veio
    // calma. Esse atraso não prova calma: só o passo da própria leitura entra.
    clock += 12_000;
    waiting = 0;
    const calm = dbSignal.sample();
    expect(calm.waitingRatio).toBeCloseTo(0.5);
    expect(calm.level).toBe(0);
    // A espera medida só sai do anel pelo caminho normal (uma posição por
    // leitura): com leituras calmas por uma janela inteira ela some.
    clock += SAMPLE;
    expect(dbSignal.sample().waitingRatio).toBeCloseTo(0.5);
    expect(pool(10, 0).waitingRatio).toBe(0);
    expect(dbSignal.snapshot().level).toBe(0);
  });

  it("leitura com espera depois de um atraso soma à espera real já medida (sem apagá-la)", () => {
    pool(2.5, 3); // 10 amostras esperando: 25%
    clock += 6_000;
    waiting = 3;
    const one = dbSignal.sample();
    // 10 já medidas + a leitura, que vale até 23 posições — as livres do anel.
    expect(one.waitingRatio).toBeGreaterThan(0.25);
    expect(one.waitingRatio).toBeLessThanOrEqual(1);
  });

  it("relógio que anda para trás ou vira NaN não quebra nem sobe o nível", () => {
    pool(1, 3);
    clock -= 5_000; // salto para trás
    waiting = 3;
    expect(() => dbSignal.sample()).not.toThrow();
    clock = Number.NaN;
    expect(() => dbSignal.sample()).not.toThrow();
    expect(dbSignal.snapshot().level).toBe(0);
  });

  it("leitor que lança, devolve NaN/negativo/texto: vale 0 e nunca lança", () => {
    for (const bad of [
      () => {
        throw new Error("pool destruído");
      },
      () => Number.NaN,
      () => -3,
      () => "muito" as unknown as number,
      () => undefined as unknown as number,
    ]) {
      const sig = new DbPoolSignal(bad, () => clock, () => getDbPoolConfig());
      for (let i = 0; i < 80; i++) {
        clock += SAMPLE;
        expect(() => sig.sample()).not.toThrow();
      }
      expect(sig.snapshot().level).toBe(0);
      expect(sig.snapshot().waiting).toBe(0);
    }
  });

  it("loga a MUDANÇA de nível (uma linha por mudança), nunca uma por amostra nem por requisição", async () => {
    pool(6, 3); // 0 → 1
    pool(20, 3); // fica no 1, vai ao 2
    for (let i = 0; i < 50; i++) await call("GET", "/api/painel/service");
    expect(logSpies.warn).toHaveBeenCalledTimes(2);
    expect(logSpies.warn.mock.calls[0][0]).toMatchObject({
      signal: "db_pool",
      from: 0,
      to: 1,
      enforce: false,
    });
    expect(logSpies.warn.mock.calls[0][1]).toContain("só medindo");
    expect(logSpies.warn.mock.calls[1][0]).toMatchObject({ from: 1, to: 2 });
    pool(12, 0); // 2 → 0
    expect(logSpies.info).toHaveBeenCalledTimes(1);
    expect(logSpies.info.mock.calls[0][0]).toMatchObject({ signal: "db_pool", from: 2, to: 0 });
  });

  it("com enforce ligado o log não diz 'só medindo'", () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    pool(6, 3);
    expect(logSpies.warn.mock.calls[0][0]).toMatchObject({ enforce: true });
    expect(logSpies.warn.mock.calls[0][1]).not.toContain("só medindo");
  });
});

describe("leitura do pool registrado (`registerDbPool`)", () => {
  it("lê waitingCount; sem pool, valor inválido ou getter que lança vale 0", () => {
    expect(readDbPoolWaiting()).toBe(0); // nenhum pool registrado
    registerDbPool({ totalCount: 20, idleCount: 0, waitingCount: 7 });
    expect(readDbPoolWaiting()).toBe(7);
    registerDbPool({ waitingCount: -2 });
    expect(readDbPoolWaiting()).toBe(0);
    registerDbPool({ waitingCount: Number.NaN });
    expect(readDbPoolWaiting()).toBe(0);
    registerDbPool({});
    expect(readDbPoolWaiting()).toBe(0);
    registerDbPool({
      get waitingCount(): number {
        throw new Error("pool encerrado");
      },
    });
    expect(readDbPoolWaiting()).toBe(0);
  });

  it("acompanha o pool vivo (o objeto é lido a cada amostra, não copiado)", () => {
    const live = { totalCount: 20, idleCount: 0, waitingCount: 0 };
    registerDbPool(live);
    dbSignal = new DbPoolSignal(readDbPoolWaiting, () => clock, () => getDbPoolConfig());
    live.waitingCount = 9;
    for (let i = 0; i < 24; i++) {
      clock += SAMPLE;
      dbSignal.sample();
    }
    expect(dbSignal.snapshot().level).toBe(1);
  });
});

describe("só medir (padrão) contra recusar (OVERLOAD_DB_POOL_ENFORCE=1)", () => {
  it("só medindo: nada é recusado em nenhum nível; conta por classe o que recusaria", async () => {
    driveToLevel(1);
    const before = {
      report: await dbRejections("report_read", "measure"),
      acc: await dbRejections("accessory", "measure"),
      heavy: await dbRejections("heavy_read", "measure"),
      essential: await dbRejections("essential", "measure"),
      cached: await dbRejections("cached_read", "measure"),
      enforced: await dbRejections("report_read", "enforce"),
      rej503: await counter("crm_api_cost_rejections_total", { class: "report_read", status: "503" }),
    };
    // Nível 1: relatório e acessória (que o event loop também recusaria no 1).
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect(await call("GET", "/api/deals")).toBeNull();
    expect(await call("GET", "/api/conversations", true)).toBeNull();
    expect(await call("POST", "/api/agents/me/ping")).toBeNull();
    expect(await call("GET", "/api/conversations/c1/messages")).toBeNull(); // heavy: só no 2
    expect(await call("GET", "/api/deals", false, true)).toBeNull(); // busca de negócios: pesada, só no 2
    expect((await dbRejections("report_read", "measure")) - before.report).toBe(3);
    expect((await dbRejections("accessory", "measure")) - before.acc).toBe(1);
    expect((await dbRejections("heavy_read", "measure")) - before.heavy).toBe(0);

    // Nível 2: leitura pesada também entra na conta.
    pool(10, 3);
    expect(dbSignal.snapshot().level).toBe(2);
    expect(await call("GET", "/api/conversations/c1/messages")).toBeNull();
    expect((await dbRejections("heavy_read", "measure")) - before.heavy).toBe(1);
    expect(await call("GET", "/api/deals", false, true)).toBeNull();
    expect((await dbRejections("heavy_read", "measure")) - before.heavy).toBe(2);

    // Nunca contam: envio, salvar, mover, login, lista do inbox.
    for (const [m, path] of [
      ["POST", "/api/conversations/c1/messages"],
      ["PATCH", "/api/deals/d1"],
      ["POST", "/api/deals/d1/move"],
      ["POST", "/api/auth/callback/credentials"],
      ["GET", "/api/conversations"],
    ] as const) {
      expect(await call(m, path)).toBeNull();
    }
    // A diferença do contador, não o valor global: o registro de métricas é
    // do processo e outros testes do arquivo já mexeram nele.
    expect((await dbRejections("essential", "measure")) - before.essential).toBe(0);
    expect((await dbRejections("cached_read", "measure")) - before.cached).toBe(0);
    // Nenhum 503 de verdade, nem em métrica, nem em log de rejeição.
    expect(
      (await counter("crm_api_cost_rejections_total", { class: "report_read", status: "503" })) -
        before.rej503,
    ).toBe(0);
    expect(emitted).toHaveLength(0);
    expect((await dbRejections("report_read", "enforce")) - before.enforced).toBe(0);
  });

  it("OVERLOAD_DB_POOL_ENFORCE=0 é o mesmo que ausente", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "0";
    driveToLevel(2);
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect(await call("GET", "/api/conversations/c1/messages")).toBeNull();
  });

  it("recusando: 503 OVERLOADED na ordem dos níveis; essencial e leitura comum nunca", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    driveToLevel(1);
    const enforcedBefore = await dbRejections("report_read", "enforce");

    const report = await call("GET", "/api/painel/service");
    expect(report?.status).toBe(503);
    expect(report!.headers.get("Retry-After")).toBe("5");
    expect(await report!.json()).toEqual({
      message: "Servidor ocupado. Tente novamente em instantes.",
      code: "OVERLOADED",
      class: "report_read",
      retryAfterMs: 5_000,
    });
    expect((await call("GET", "/api/deals"))?.status).toBe(503);
    expect((await call("GET", "/api/conversations", true))?.status).toBe(503);
    expect((await call("POST", "/api/agents/me/ping"))?.status).toBe(503);
    expect(await call("GET", "/api/conversations/c1/messages")).toBeNull(); // heavy: só no nível 2
    // A busca de negócios (inbox e funil) é pesada: com "Nenhum resultado" na
    // tela quando falha, ela não cai já no nível 1.
    expect(await call("GET", "/api/deals", false, true)).toBeNull();
    expect((await dbRejections("report_read", "enforce")) - enforcedBefore).toBe(3);
    // O log de rejeição diz qual sinal recusou.
    expect(emitted[0]).toMatchObject({ reason: "overload", signal: "db_pool", class: "report_read" });

    pool(10, 3);
    expect(dbSignal.snapshot().level).toBe(2);
    const heavy = await call("GET", "/api/conversations/c1/messages");
    expect(heavy?.status).toBe(503);
    expect(await heavy!.json()).toMatchObject({ code: "OVERLOADED", class: "heavy_read" });
    expect((await call("GET", "/api/painel/service"))?.status).toBe(503);
    const search = await call("GET", "/api/deals", false, true); // no nível 2 a busca também cai
    expect(search?.status).toBe(503);
    expect(await search!.json()).toMatchObject({ code: "OVERLOADED", class: "heavy_read" });

    for (const [m, path] of [
      ["POST", "/api/conversations/c1/messages"],
      ["POST", "/api/conversations/c1/attachments"],
      ["PATCH", "/api/deals/d1"],
      ["PUT", "/api/contacts/c1"],
      ["POST", "/api/deals/d1/move"],
      ["POST", "/api/auth/callback/credentials"],
      ["GET", "/api/auth/session"],
      ["GET", "/api/conversations"],
    ] as const) {
      expect(await call(m, path)).toBeNull();
    }
  });

  it("depois que a espera passa, o sinal desce e volta a atender tudo", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    driveToLevel(2);
    expect((await call("GET", "/api/painel/service"))?.status).toBe(503);
    pool(12, 0);
    expect(dbSignal.snapshot().level).toBe(0);
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect(await call("GET", "/api/conversations/c1/messages")).toBeNull();
  });
});

describe("pool ocupado e event loop normal (o incidente de 16 e 18/12)", () => {
  it("recusando: 503 só no relatório; envio, salvar, mover, login e lista de conversas passam", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    // Event loop saudável: p99 de 20 ms; o banco sem conexão livre e fila de espera.
    p99 = 20;
    registerDbPool({ totalCount: 20, idleCount: 0, waitingCount: 0 });
    const live = { totalCount: 20, idleCount: 0, waitingCount: 12 };
    registerDbPool(live);
    dbSignal = new DbPoolSignal(readDbPoolWaiting, () => clock, () => getDbPoolConfig());
    setOverloadGuardForTests(guard, { dbSignal, uptimeMs: () => uptime });
    for (let i = 0; i < 24; i++) {
      clock += SAMPLE;
      guard.tick();
      dbSignal.sample();
    }
    expect(guard.snapshot().level).toBe(0);
    expect(dbSignal.snapshot().level).toBe(1);
    expect(getEffectiveOverloadLevel()).toBe(1);

    for (const path of [
      "/api/painel/deals",
      "/api/painel/service",
      "/api/painel/team",
      "/api/painel/insights",
      "/api/analytics/revenue",
      "/api/analytics/tabulations",
      "/api/dashboard",
      "/api/reports/messaging",
      "/api/deals",
    ]) {
      const res = await call("GET", path);
      expect(res?.status, path).toBe(503);
      expect(await res!.json()).toMatchObject({ code: "OVERLOADED", class: "report_read" });
    }
    expect((await call("GET", "/api/conversations", true))?.status).toBe(503);

    for (const [m, path] of [
      ["POST", "/api/conversations/c1/messages"], // enviar mensagem
      ["POST", "/api/conversations/c1/template"],
      ["POST", "/api/conversations/c1/attachments"],
      ["PATCH", "/api/deals/d1"], // salvar
      ["PUT", "/api/contacts/c1"],
      ["POST", "/api/deals/d1/move"], // mover negócio
      ["POST", "/api/auth/callback/credentials"], // login
      ["GET", "/api/auth/session"],
      ["GET", "/api/conversations"], // lista de conversas
      ["GET", "/api/me/bootstrap"],
      ["GET", "/api/dashboard/layout"],
      ["GET", "/api/dashboard/me"], // fila do operador na tela inicial
    ] as const) {
      expect(await call(m, path), `${m} ${path}`).toBeNull();
    }
    // Busca de negócios (inbox e funil): não cai no nível 1 do banco.
    expect(await call("GET", "/api/deals", false, true)).toBeNull();
  });

  it("só medindo, o mesmo pool ocupado não recusa ninguém", async () => {
    registerDbPool({ totalCount: 20, idleCount: 0, waitingCount: 12 });
    dbSignal = new DbPoolSignal(readDbPoolWaiting, () => clock, () => getDbPoolConfig());
    setOverloadGuardForTests(guard, { dbSignal, uptimeMs: () => uptime });
    for (let i = 0; i < 40; i++) {
      clock += SAMPLE;
      dbSignal.sample();
    }
    expect(dbSignal.snapshot().level).toBe(1);
    expect(getEffectiveOverloadLevel()).toBe(0); // em vigor: só o event loop
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect(await call("GET", "/api/deals")).toBeNull();
  });
});

describe("os dois sinais: vale o maior nível", () => {
  it("event loop no nível 2 e banco no 1: leitura pesada é recusada pelo event loop", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    driveToLevel(1);
    p99 = 600;
    clock += 2_000;
    guard.tick();
    expect(guard.snapshot().level).toBe(2);
    expect(getEffectiveOverloadLevel()).toBe(2);
    expect(checkOverload("heavy_read")).toMatchObject({ signal: "event_loop" });
    // Não é o banco que recusa: a conta dele não sobe.
    const before = await dbRejections("heavy_read", "enforce");
    await call("GET", "/api/conversations/c1/messages");
    expect((await dbRejections("heavy_read", "enforce")) - before).toBe(0);
  });

  it("banco no nível 2 com o event loop normal: leitura pesada é recusada pelo banco", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    driveToLevel(2);
    expect(guard.snapshot().level).toBe(0);
    expect(checkOverload("heavy_read")).toMatchObject({ signal: "db_pool", retryAfterMs: 5_000 });
    expect(getEffectiveOverloadLevel()).toBe(2);
  });

  it("só medindo, o que o event loop já recusa não entra na conta do banco (conta só o que o banco recusaria SOZINHO)", async () => {
    driveToLevel(1);
    p99 = 250;
    clock += 2_000;
    guard.tick();
    expect(guard.snapshot().level).toBe(1);
    const before = await dbRejections("report_read", "measure");
    expect((await call("GET", "/api/painel/service"))?.status).toBe(503); // event loop
    expect((await dbRejections("report_read", "measure")) - before).toBe(0);
  });

  it("só medindo, `crm_overload_level` segue o event loop; com enforce, o maior", () => {
    driveToLevel(2);
    expect(getEffectiveOverloadLevel()).toBe(0);
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    expect(getEffectiveOverloadLevel()).toBe(2);
  });
});

describe("aquecimento do processo vale para os dois sinais", () => {
  it("recusando, no aquecimento passa e conta em warmup_spared; aos 60 s recusa", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    driveToLevel(1);
    uptime = 5_000;
    const spared = () => counter("crm_overload_warmup_spared_total", { class: "report_read" });
    const s0 = await spared();
    const e0 = await dbRejections("report_read", "enforce");
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect((await spared()) - s0).toBe(1);
    expect((await dbRejections("report_read", "enforce")) - e0).toBe(0);

    uptime = 59_999;
    expect(await call("GET", "/api/painel/service")).toBeNull();
    uptime = 60_000;
    expect((await call("GET", "/api/painel/service"))?.status).toBe(503);
    expect((await dbRejections("report_read", "enforce")) - e0).toBe(1);
  });

  it("só medindo, no aquecimento não conta como 'recusaria' (o aquecimento também pouparia)", async () => {
    driveToLevel(1);
    uptime = 5_000;
    const m0 = await dbRejections("report_read", "measure");
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect((await dbRejections("report_read", "measure")) - m0).toBe(0);
    uptime = 60_000;
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect((await dbRejections("report_read", "measure")) - m0).toBe(1);
  });

  it("o nível do banco é medido durante o aquecimento (só a recusa espera)", () => {
    uptime = 1_000;
    pool(6, 3);
    expect(getDbPoolSnapshot().level).toBe(1);
  });
});

describe("OVERLOAD_P99_MS=0 desliga a proteção inteira, inclusive o sinal do banco", () => {
  it("nenhum 503 mesmo com enforce ligado e o banco no nível 2; gauges do banco em 0", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    driveToLevel(2);
    process.env.OVERLOAD_P99_MS = "0";
    expect(checkOverload("report_read")).toBeNull();
    expect(checkOverload("heavy_read")).toBeNull();
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect(await call("GET", "/api/conversations/c1/messages")).toBeNull();
    expect(await call("POST", "/api/agents/me/ping")).toBeNull();
    expect(getDbPoolSnapshot()).toEqual({ level: 0, waitingRatio: 0, waiting: 0 });
  });
});

describe("sem pool registrado (ou sem amostrador): o sinal vale 0 e nada cai", () => {
  it("sem sinal injetado, no Vitest o amostrador não liga: nível 0, nada recusado", async () => {
    process.env.OVERLOAD_DB_POOL_ENFORCE = "1";
    setOverloadGuardForTests(guard); // sem dbSignal
    expect(getDbPoolSnapshot()).toEqual({ level: 0, waitingRatio: 0, waiting: 0 });
    expect(await call("GET", "/api/painel/service")).toBeNull();
    expect(await call("GET", "/api/conversations/c1/messages")).toBeNull();
  });

  it("sinal sem pool registrado: lê 0 e fica no nível 0", () => {
    dbSignal = new DbPoolSignal(readDbPoolWaiting, () => clock, () => getDbPoolConfig());
    for (let i = 0; i < 80; i++) {
      clock += SAMPLE;
      dbSignal.sample();
    }
    expect(dbSignal.snapshot().level).toBe(0);
  });
});

describe("métricas", () => {
  it("expõe o nível e a fração do banco no scrape, e o contador por classe e modo", async () => {
    driveToLevel(1);
    await call("GET", "/api/painel/service");
    const { body } = await renderMetrics();
    expect(body).toMatch(/crm_overload_db_pool_level\{[^}]*\} 1/);
    expect(body).toMatch(/crm_overload_db_pool_waiting_ratio\{[^}]*\} 0\.6/);
    expect(body).toMatch(
      /crm_overload_db_pool_rejections_total\{[^}]*class="report_read"[^}]*mode="measure"[^}]*\} \d+/,
    );
    // Em vigor: só medindo, igual ao event loop (0).
    expect(body).toMatch(/crm_overload_level\{[^}]*\} 0/);
  });
});
