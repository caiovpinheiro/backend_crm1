import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ConexaoNaoELeituraError, ErroBanco, PsqlBanco, classificarErro, garantirLeitura, interpretarSaida, montarScript, type Banco, type IdentidadeBanco } from "./banco";
import { SQL_CALIBRACAO_M3, SQL_CALIBRACAO_M5, calibracaoParaMarkdown, calibrar } from "./calibracao";
import { carregarConsultas, lintSql } from "./consultas";
import { UsoInvalidoError, decidir, executar, type OpcoesExecucao } from "./executor";
import { AVISO_MODO_ANTIGO, AVISO_SEM_VOLTAR_AUTOMATICO, fimDaObservacao } from "./politica";
import { paraMarkdown } from "./relatorio";
import { APLICAVEIS, AVALIADORES, CODIGOS_ERRO_IGNORADO, CODIGOS_ERRO_PREVISTO, CODIGOS_ERRO_PROVEDOR, DEPENDEM_DA_LINHA_DE_BASE, classificarCodigoErro, julgarErroIa, julgarFalhaEnvio } from "./regras";
import { ANOTACAO_DECLARADO, lintSinais, provedorDeArquivo, provedorDeCaminho, revisaoOpaca, type Fetcher } from "./servicos";
import type { ItemServico, RelatorioJson, Row, Veredito } from "./tipos";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), "consultas");
const CONSULTAS = carregarConsultas(DIR);
const SHA = "abcf6a06e1c9d0f1a2b3c4d5e6f708192a3b4c5d";
const SHA_FE = "c6619fbb2b6cad57a70300ac3b36bdc5a015c00f";
const PUBLICADO = new Date("2026-12-15T10:00:00Z");
const AGORA_DB = (minDepois: number) => new Date(PUBLICADO.getTime() + minDepois * 60000).toISOString();

const IDENTIDADE_OK: IdentidadeBanco = { usuario: "claude_leitura", somenteLeitura: "on", superusuario: false, permissoesDeEscrita: 0 };

type Resposta = Row[] | Error;

/** Banco simulado: responde pelo id do cabeçalho (-- id: M1) ou por um trecho do SQL do sinal do worker. */
class BancoFalso implements Banco {
  consultasFeitas: string[] = [];
  respostas: Record<string, Resposta> = {};
  /** Respostas consumidas uma por chamada; acabando, vale `respostas`. */
  sequencias: Record<string, Resposta[]> = {};
  constructor(
    public minDepois: number,
    public id: IdentidadeBanco = IDENTIDADE_OK,
  ) {}
  async identidade() {
    return this.id;
  }
  async consultar(sql: string): Promise<Row[]> {
    this.consultasFeitas.push(sql);
    const m = /^-- id: (M\d+)/m.exec(sql);
    let chave: string;
    if (m) chave = m[1];
    else if (/SELECT now\(\)/.test(sql)) return [{ agora: AGORA_DB(this.minDepois) }];
    else if (sql.includes("v_meta_status_events")) chave = "W:meta";
    else if (sql.includes("'template'")) chave = "W:campanhas";
    else if (sql.includes("event:distribuicao")) chave = "W:distribuicao";
    else if (sql.includes("automation_logs")) chave = "W:automacoes";
    else if (sql.includes("source LIKE")) chave = "W:etl";
    else if (sql.includes("authorType")) chave = "W:whatsapp";
    else if (sql.includes("bulk_operations")) chave = "W:leads";
    else if (sql.includes("baileys_auth_keys")) chave = "W:baileys";
    else throw new Error(`consulta inesperada: ${sql.slice(0, 40)}`);
    const r = this.sequencias[chave]?.length ? this.sequencias[chave].shift()! : (this.respostas[chave] ?? VIVO_PADRAO[chave] ?? []);
    if (r instanceof Error) throw r;
    return r;
  }
}

const vivo = (extra: Row = {}): Row[] => [{ recente: 50, n_1h: 150, n_24h: 3000, ultimo: "2026-12-15T10:39:00", ...extra }];
const VIVO_PADRAO: Record<string, Resposta> = {
  "W:meta": vivo({ atrasados: 0 }),
  "W:whatsapp": vivo(),
  "W:automacoes": vivo(),
  "W:campanhas": vivo(),
  "W:distribuicao": vivo(),
  "W:etl": vivo(),
  "W:leads": new ErroBanco("permission denied for table bulk_operations", "permissao"),
  "W:baileys": new ErroBanco("permission denied for table baileys_auth_keys", "permissao"),
  // Padrões saudáveis das 11 consultas.
  M1: [],
  M2: [{ org: "Cruzeiro Comercial", status: "FAILED", agora: 3, base_janela: 5 }],
  M3: [{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: 4, total: 900, pct: 0.44, falhas_60: 8, total_60: 1800, pct_60: 0.44, base_pct: 0.62 }],
  M4: [
    { org: "Cruzeiro EaD", direction: "in", agora: 480, semana_passada: 500 },
    { org: "Cruzeiro EaD", direction: "out", agora: 520, semana_passada: 500 },
    { org: "Cruzeiro Comercial", direction: "in", agora: 700, semana_passada: 720 },
    { org: "Dna Work", direction: "in", agora: 260, semana_passada: 250 },
  ],
  M5: [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 90, pct_transf: 26, erros_previstos: 0, erros_provedor: 0, erros_aplicacao: 0, p95_ms: 9000, transf_conferencia: 1, turnos_semana_passada: 95, turnos_60: 180, turnos_semana_passada_60: 190, hora_brt: 10 }],
  M6: [{ cruzados: 0, total: 1200 }],
  M7: [{ org: "Cruzeiro EaD", retidas: 2 }],
  M8: [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 1700, transf_conferencia: 15, reserva_prometeu_equipe: 15, sem_destino: 0, pct_transf: 30 }],
  M9: [{ codigo: "rewrite_timeout", passo: "query_rewrite", n: 10, turnos_total: 1000 }],
  M10: [{ org: "Cruzeiro EaD", turnos_com_bloqueio: 3 }],
  M11: [{ orfas: 4 }],
};

type RespHttp = { status: number; corpo: string } | Error;
/** `saude` e `revisao` aceitam uma lista: cada chamada consome o próximo item (a última se repete). */
function fetcherFalso(opts: { saude?: RespHttp | RespHttp[]; revisao?: RespHttp | RespHttp[] } = {}): Fetcher {
  const proximo = (v: RespHttp | RespHttp[] | undefined, padrao: RespHttp): RespHttp => (Array.isArray(v) ? (v.length > 1 ? v.shift()! : v[0]) : (v ?? padrao));
  return async (url) => {
    const r = url.endsWith("/api/health")
      ? proximo(opts.saude, { status: 200, corpo: '{"status":"ok"}' })
      : proximo(opts.revisao, { status: 200, corpo: JSON.stringify({ revision: revisaoOpaca(SHA_FE) }) });
    if (r instanceof Error) throw r;
    return { status: r.status, text: async () => r.corpo };
  };
}

/** /api/health com detalhe (token do monitor): "degraded" só por BANCO. Também é só alarme em destaque. */
const SAUDE_BANCO = { status: 503, corpo: JSON.stringify({ status: "degraded", db: { ok: false, error: "x" }, redis: { ok: true, latencyMs: 2 } }) };

const TODOS = ["worker-campaigns", "worker-distribution", "api", "api-public", "crm-mcp", "worker-whatsapp", "worker-meta-webhook", "worker-automations", "worker-leads", "worker-etl", "worker-baileys"];
/** Declara só a versão (sem declarar saúde): a saúde não medida continua sem prova. */
const soVersao = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "teste" }]))));
const declaracoes = provedorDeArquivo(
  JSON.stringify(Object.fromEntries(["worker-campaigns", "worker-distribution", "api", "api-public", "crm-mcp", "worker-whatsapp", "worker-meta-webhook", "worker-automations", "worker-leads", "worker-etl", "worker-baileys"].map((s) => [s, { sha: SHA, fonte: "teste", saude: "ok" }]))),
);

function opcoes(banco: BancoFalso, extra: Partial<OpcoesExecucao> = {}): OpcoesExecucao {
  return {
    modo: "pos-30min",
    sha: SHA,
    shaFrontend: SHA_FE,
    publicadoEm: PUBLICADO,
    baseline: null,
    consultas: CONSULTAS,
    banco,
    fetcher: fetcherFalso(),
    provedorVersao: declaracoes,
    ...extra,
  };
}

/** Colunas de erro da M5: previstos, provedor, aplicação (e outros). */
const ERROS = (previstos: number, provedor: number, aplicacao: number) => ({ erros_previstos: previstos, erros_provedor: provedor, erros_aplicacao: aplicacao });

const verificacao = (r: Awaited<ReturnType<typeof executar>>, id: string) => r.verificacoes.find((v) => v.id === id)!;

/** Declaração de versão ou de saúde ACEITA (SHA e boot válidos): continua "não verificável" (só anotação), sem alarme e sem "sem prova de reinício". */
const declaracaoAceita = (v: ItemServico) => v.estado === "nao_verificavel" && v.alarmeDestacado === undefined && v.detalhe.includes(ANOTACAO_DECLARADO) && !v.detalhe.includes("sem prova de reinício");
/** SHA declarado DIFERENTE do esperado, com data de boot válida: não verificável (o estado nunca muda por declaração) com o alarme "difere da esperada" em destaque. */
const versaoDiferenteComBoot = (v: ItemServico) => v.estado === "nao_verificavel" && (v.alarmeDestacado ?? "").includes("difere da esperada") && !v.detalhe.includes("sem prova");
/** Declaração de versão RECUSADA por falta de prova de reinício (boot antigo, futuro, sem fuso, ilegível): não verificável com a razão no detalhe. */
const declaracaoRecusada = (v: ItemServico) => v.estado === "nao_verificavel" && v.detalhe.includes("sem prova de reinício");

/**
 * Veredito "se só faltassem as medições que a ferramenta ainda não tem" (versão medida e sinal de vida/saúde medidos de todos os
 * serviços, frente #423, não ligada). Enquanto houver serviço sem medição o veredito real é, no máximo, "observar" (decisão do dono de
 * 12/12/2026: declaração digitada nunca libera "seguir"). Este auxiliar separa essa pendência PERMANENTE de qualquer outro motivo de
 * observar (alarme, atenção, não verificável, falha de leitura, janela parcial...): devolve "seguir" só quando TODOS os motivos são
 * dessa pendência e não há alarme em destaque. Os testes de "este problema impede seguir" usam-no para continuar provando que o
 * problema, e não a pendência de medição, é o que impede.
 */
function efetivo(r: RelatorioJson): Veredito {
  if (r.veredito !== "observar") return r.veredito;
  const soPendenciaDeMedicao = r.alarmes_destacados.length === 0 && r.motivos.every((m) => /^[\w-]+: (sem prova de versão|saúde não verificada): /.test(m) || m.startsWith("Linha de base:"));
  return soPendenciaDeMedicao ? "seguir" : "observar";
}

describe("estados e veredito", () => {
  it("tudo dentro do limiar, janela completa e versões provadas: seguir", async () => {
    const r = await executar(opcoes(new BancoFalso(40)));
    expect(efetivo(r)).toBe("seguir");
    expect(verificacao(r, "M1").estado).toBe("ok");
    expect(verificacao(r, "M6").estado).toBe("ok");
    expect(verificacao(r, "M7").estado).toBe("nao_aplicavel");
    expect(r.gatilhos_rollback.every((g) => g.situacao === false || g.situacao === "nao_avaliavel")).toBe(true);
  });

  it("valor acima do limiar de atenção mas abaixo do alarme: observar", async () => {
    const b = new BancoFalso(40);
    b.respostas.M3 = [{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: 12, total: 900, pct: 1.1, falhas_60: 20, total_60: 1800, pct_60: 1.1, base_pct: 0.62 }];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M3").estado).toBe("atencao");
    expect(r.veredito).toBe("observar");
  });

  it("alarme sem gatilho (M6 maior que zero depois da publicação): observar", async () => {
    const b = new BancoFalso(40);
    b.respostas.M6 = [{ cruzados: 7, total: 1200 }];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M6").estado).toBe("alarme");
    expect(r.veredito).toBe("observar");
  });

  it("M1 no SAC da Cruzeiro EaD atinge o gatilho G1: alarme para decisão humana (observar); só o modo antigo dá voltar", async () => {
    const b = new BancoFalso(40);
    b.respostas.M1 = [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 1 }];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M1").estado).toBe("alarme");
    expect(r.gatilhos_rollback.find((g) => g.id === "G1")!.situacao).toBe(true);
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_humanos[0]).toMatchObject({ id: "G1", situacao: "atingido", medido: "1 bloqueio(s) em 30 min", base: "esperado 0" });
    expect(r.alarmes_humanos[0].alvo).toContain("f4fd2c96");
    const antigo = await executar(opcoes(b, { modoMetricas: "rollback-por-metrica" }));
    expect(antigo.veredito).toBe("voltar");
    expect(antigo.motivos[0]).toContain("MODO ANTIGO");
    expect(antigo.motivos.join(" ")).toContain("f4fd2c96");
    expect(paraMarkdown(antigo)).toContain("MODO ANTIGO: ROLLBACK POR MÉTRICA");
  });

  it("M1 com 10 ou mais bloqueios somados numa org atinge G1; abaixo disso, em org secundária, é só atenção", async () => {
    const b = new BancoFalso(40);
    b.respostas.M1 = [{ org: "Sumare EaD", canal_marca: "abc123", bloqueadas: 4 }];
    let r = await executar(opcoes(b));
    expect(verificacao(r, "M1").estado).toBe("atencao");
    expect(r.veredito).toBe("observar");
    b.respostas.M1 = [
      { org: "Sumare EaD", canal_marca: "abc123", bloqueadas: 6 },
      { org: "Sumare EaD", canal_marca: "def456", bloqueadas: 5 },
    ];
    r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G1")!.situacao).toBe(true);
    expect(r.veredito).toBe("observar");
  });

  it("queda de 60% na entrada em org grande atinge G2 com a janela completa: alarme humano com alvo sugerido", async () => {
    const b = new BancoFalso(40);
    b.respostas.M4 = [{ org: "Cruzeiro EaD", direction: "in", agora: 200, semana_passada: 500 }];
    const r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G2")!.situacao).toBe(true);
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_humanos[0]).toMatchObject({ id: "G2", base: "500 mensagens na mesma janela da semana passada" });
    expect(r.alarmes_humanos[0].medido).toContain("60");
  });

  it("queda do total de turnos acima de 50% atinge G3; erro de aplicação acima de 1% também (ambos só alarme humano)", async () => {
    const b = new BancoFalso(70);
    b.respostas.M5 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 30, pct_transf: 26, ...ERROS(0, 0, 0), p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: 120, turnos_60: 60, turnos_semana_passada_60: 250, hora_brt: 10 }];
    expect((await executar(opcoes(b))).gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe(true);
    b.respostas.M5 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 100, pct_transf: 26, ...ERROS(0, 0, 5), p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: 100, turnos_60: 200, turnos_semana_passada_60: 200, hora_brt: 10 }];
    const r = await executar(opcoes(b));
    expect(r.veredito).toBe("observar");
    expect(r.gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe(true);
    expect((await executar(opcoes(b, { modoMetricas: "rollback-por-metrica" }))).veredito).toBe("voltar");
  });

  it("M5: conferência acima de 5 às 7h BRT é alarme, mas 8 fora dessa faixa (limite 15) não é", async () => {
    const b = new BancoFalso(40);
    const linha = (hora: number) => [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 60, pct_transf: 26, ...ERROS(0, 0, 0), p95_ms: 9000, transf_conferencia: 8, turnos_semana_passada: 60, hora_brt: hora }];
    b.respostas.M5 = linha(7);
    expect(verificacao(await executar(opcoes(b)), "M5").estado).toBe("alarme");
    b.respostas.M5 = linha(11);
    expect(verificacao(await executar(opcoes(b)), "M5").estado).not.toBe("alarme");
  });

  it("G5 (atendimento) só vale com 60 min desde a publicação; antes disso fica pendente; depois, alarme humano e o veredito é observar", async () => {
    const b = new BancoFalso(40);
    b.respostas.M3 = [{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: 30, total: 900, pct: 3.3, falhas_60: 60, total_60: 1800, pct_60: 3.3, base_pct: 0.62 }];
    let r = await executar(opcoes(b));
    expect(verificacao(r, "M3").estado).toBe("alarme");
    expect(r.gatilhos_rollback.find((g) => g.id === "G5")!.situacao).toBe("pendente");
    expect(r.veredito).toBe("observar");
    b.minDepois = 65;
    r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G5")!.situacao).toBe(true);
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_humanos).toHaveLength(1);
    expect(r.alarmes_humanos[0].alvo).toContain("f4fd2c96");
  });

  it("M8 no modo 24h: transferência de 39% no SAC com mais de 1.000 turnos atinge G4, mas outro agente a 39% não", async () => {
    const b = new BancoFalso(1440);
    b.respostas.M8 = [{ org: "Cruzeiro EaD", agente: "98401a", turnos: 1900, transf_conferencia: 0, reserva_prometeu_equipe: 0, sem_destino: 0, pct_transf: 39 }];
    let r = await executar(opcoes(b, { modo: "pos-24h" }));
    expect(verificacao(r, "M8").estado).toBe("ok");
    b.respostas.M8 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 1700, transf_conferencia: 12, reserva_prometeu_equipe: 12, sem_destino: 0, pct_transf: 39 }];
    r = await executar(opcoes(b, { modo: "pos-24h" }));
    expect(r.gatilhos_rollback.find((g) => g.id === "G4")!.situacao).toBe(true);
    expect(r.veredito).toBe("observar");
  });

  it("M9: rewrite_timeout acima de 5% dos turnos é alarme", async () => {
    const b = new BancoFalso(1440);
    b.respostas.M9 = [{ codigo: "rewrite_timeout", passo: "query_rewrite", n: 80, turnos_total: 1000 }];
    const r = await executar(opcoes(b, { modo: "pos-24h" }));
    expect(verificacao(r, "M9").estado).toBe("alarme");
  });

  it("M11 compara com a linha de base gravada", async () => {
    const base = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: null }));
    expect(verificacao(base, "M11").estado).toBe("referencia");
    base.verificacoes.find((v) => v.id === "M11")!.linhas[0].valor = 20;
    const b = new BancoFalso(1440);
    b.respostas.M11 = [{ orfas: 45 }];
    const r = await executar(opcoes(b, { modo: "pos-24h", baseline: base }));
    expect(verificacao(r, "M11").estado).toBe("alarme");
    expect(verificacao(r, "M11").linhas[0].base).toBe(20);
  });
});

describe("falhas nunca viram ok", () => {
  it("consulta que falha vira erro e impede seguir", async () => {
    const b = new BancoFalso(40);
    b.respostas.M2 = new ErroBanco("canceling statement due to statement timeout", "outro");
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M2").estado).toBe("erro");
    expect(verificacao(r, "M2").erro).toContain("timeout");
    expect(r.veredito).toBe("observar");
  });

  it("tabela sem permissão vira não verificável, e não ok", async () => {
    const b = new BancoFalso(40);
    b.respostas.M3 = new ErroBanco('permission denied for table messages', "permissao");
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M3").estado).toBe("nao_verificavel");
    expect(verificacao(r, "M3").estado).not.toBe("ok");
    expect(r.gatilhos_rollback.find((g) => g.id === "G5")!.situacao).toBe("nao_avaliavel");
    expect(r.veredito).toBe("observar");
  });

  it("janela de 30 min ainda parcial (run aos 10 min) impede seguir", async () => {
    const r = await executar(opcoes(new BancoFalso(10)));
    expect(verificacao(r, "M1").janelaParcial).toBe(true);
    expect(r.veredito).toBe("observar");
  });

  it("depois de rollback com janela parcial, alarme é rebaixado para atenção e o gatilho fica pendente", async () => {
    const b = new BancoFalso(10);
    b.respostas.M1 = [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 3 }];
    const r = await executar(opcoes(b, { modo: "pos-rollback" }));
    expect(verificacao(r, "M1").estado).toBe("atencao");
    expect(r.gatilhos_rollback.find((g) => g.id === "G1")!.situacao).toBe("pendente");
    expect(r.veredito).toBe("observar");
    expect(r.pendencias_manuais.join(" ")).toContain("reiniciar worker-campaigns");
  });

  it("M6 é referência na linha de base; depois de rollback sem o alvo informado é não verificável (oitava conferência P1)", async () => {
    const b = new BancoFalso(0);
    b.respostas.M6 = [{ cruzados: 40, total: 1200 }];
    const base = await executar(opcoes(b, { modo: "linha-de-base", publicadoEm: null }));
    expect(verificacao(base, "M6").estado).toBe("referencia");
    b.minDepois = 45;
    const rb = await executar(opcoes(b, { modo: "pos-rollback" }));
    expect(verificacao(rb, "M6").estado).toBe("nao_verificavel");
  });

  it("B1: sem declaração de versão de nenhum serviço, nunca seguir (pos-30min e pos-rollback)", async () => {
    const so2 = provedorDeArquivo(JSON.stringify({ "worker-campaigns": SHA, "worker-distribution": SHA }));
    for (const modo of ["pos-30min", "pos-rollback"] as const) {
      const r = await executar(opcoes(new BancoFalso(45), { modo, provedorVersao: so2 }));
      expect(r.veredito, modo).toBe("observar");
      expect(r.motivos.join(" ")).toContain("api: sem prova de versão");
      expect(r.pendencias_manuais.join(" ")).toContain("worker-etl");
    }
    const nenhum = await executar(opcoes(new BancoFalso(45), { provedorVersao: null }));
    expect(nenhum.veredito).toBe("observar");
  });

  it("N1: pos-rollback com alvo que mantém o #407 exige M6 = 0; sem alvo pede a informação", async () => {
    const b = new BancoFalso(45);
    b.respostas.M6 = [{ cruzados: 3, total: 100 }];
    expect(verificacao(await executar(opcoes(b, { modo: "pos-rollback", alvoMantem407: true })), "M6").estado).toBe("alarme");
    const sem = await executar(opcoes(b, { modo: "pos-rollback" }));
    expect(sem.pendencias_manuais.join(" ")).toContain("--rollback-mantem-407");
  });

  it("N2: M4 sem nenhuma org com amostra não é ok: não avaliado e G2 não avaliável", async () => {
    const b = new BancoFalso(40);
    b.respostas.M4 = [{ org: "Cruzeiro EaD", direction: "in", agora: 10, semana_passada: 50 }];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M4").estado).toBe("nao_verificavel");
    expect(r.gatilhos_rollback.find((g) => g.id === "G2")!.situacao).toBe("nao_avaliavel");
    expect(r.veredito).toBe("observar");
  });

  it("N4: worker-whatsapp com fila pendente há mais de 5 min não aparece como ok", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:whatsapp"] = vivo({ pendentes_antigas: 30 });
    const r = await executar(opcoes(b));
    expect(r.servicos.find((s) => s.servico === "worker-whatsapp")!.estado).toBe("alarme");
  });

  it("erro na linha de base nunca produz o veredito voltar", async () => {
    const b = new BancoFalso(0);
    b.respostas.M1 = [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 30 }];
    const r = await executar(opcoes(b, { modo: "linha-de-base", publicadoEm: null }));
    expect(r.veredito).toBe("observar");
  });

  it("modo pós-publicação sem o momento da publicação é uso inválido", async () => {
    await expect(executar(opcoes(new BancoFalso(40), { publicadoEm: null }))).rejects.toBeInstanceOf(UsoInvalidoError);
  });
});

describe("serviços, workers e versões", () => {
  it("worker direto sem atividade fica parado (alarme); indireto sem atividade fica não verificável", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:automacoes"] = [{ recente: 0, n_1h: 0, n_24h: 100, ultimo: "2026-12-15T05:00:00" }];
    b.respostas["W:campanhas"] = [{ recente: 0, n_1h: 0, n_24h: 0, ultimo: null }];
    const r = await executar(opcoes(b, { provedorVersao: soVersao }));
    const aut = r.servicos.find((s) => s.servico === "worker-automations" && s.verificacao.startsWith("automation_logs"))!;
    const camp = r.servicos.find((s) => s.servico === "worker-campaigns" && s.verificacao.startsWith("messages"))!;
    expect(aut.estado).toBe("alarme");
    expect(aut.detalhe).toContain("sem atividade");
    expect(camp.estado).toBe("nao_verificavel");
    // Zero atividade sozinho é alarme para uma pessoa: observar.
    expect(r.veredito).toBe("observar");
  });

  it("fila do webhook com atraso gera atenção; workers sem permissão ficam não verificáveis mas não bloqueiam", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = vivo({ atrasados: 7 });
    const r = await executar(opcoes(b, { provedorVersao: soVersao }));
    expect(r.servicos.find((s) => s.servico === "worker-meta-webhook")!.estado).toBe("atencao");
    expect(r.servicos.find((s) => s.servico === "worker-leads" && s.verificacao.startsWith("leitura"))!.estado).toBe("nao_verificavel");
  });

  it("versão dos workers de reinício manual sem prova impede seguir; a declaração conferida NÃO libera (só anota)", async () => {
    const sem = await executar(opcoes(new BancoFalso(40), { provedorVersao: null }));
    expect(sem.veredito).toBe("observar");
    expect(sem.pendencias_manuais.join(" ")).toContain("GIT_SHA");
    const errada = provedorDeArquivo(JSON.stringify({ "worker-campaigns": { sha: "f4fd2c96ef23", fonte: "log de boot", bootEm: "2026-12-15T10:05:00Z" }, "worker-distribution": SHA }));
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: errada }));
    expect(r.servicos.find((s) => s.servico === "worker-campaigns" && s.verificacao.startsWith("versão"))!.estado).toBe("nao_verificavel");
    // Versão DECLARADA diferente da esperada: alarme em destaque para uma pessoa, nunca voltar (declaração não é prova inequívoca) e sem mudar o estado.
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.join(" ")).toContain("worker-campaigns");
  });

  it("frontend: a revisão pública precisa bater com o SHA esperado", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ revisao: { status: 200, corpo: '{"revision":"d5c70e586e24"}' } }) }));
    expect(r.servicos.find((s) => s.servico === "frontend")!.estado).toBe("alarme");
    expect(revisaoOpaca(SHA_FE)).toBe("3a42cab6f1ff");
  });

  it("API degraded ou draining lida com sucesso é alarme para pessoa (nunca técnico); falha de leitura (rede, HTTP, corpo ilegível, status desconhecido) é não verificável, nunca voltar", async () => {
    const saude = (r: Awaited<ReturnType<typeof executar>>) => r.servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("GET"))!;
    for (const resp of [{ status: 200, corpo: '{"status":"degraded"}' }, { status: 503, corpo: '{"status":"degraded"}' }, { status: 503, corpo: '{"status":"draining"}' }]) {
      const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: resp }) }));
      expect(saude(r), resp.corpo).toMatchObject({ estado: "alarme", dominio: "saude" });
      expect(r.veredito).toBe("observar");
    }
    for (const falha of [new Error("ECONNREFUSED"), new Error("This operation was aborted"), { status: 503, corpo: "" }, { status: 502, corpo: '{"status":"ok"}' }, { status: 200, corpo: "<html>" }, { status: 200, corpo: '{"status":"error"}' }]) {
      const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: soVersao, fetcher: fetcherFalso({ saude: falha }) }));
      expect(saude(r).estado, String(falha instanceof Error ? falha.message : falha.status)).toBe("nao_verificavel");
      expect(saude(r).detalhe).toContain("falha de monitoramento");
      expect(r.veredito).toBe("observar");
    }
  });
});

describe("somente leitura e privacidade", () => {
  it("recusa conexão que não é de leitura sem executar nenhuma consulta", async () => {
    for (const id of [
      { ...IDENTIDADE_OK, usuario: "doadmin" },
      { ...IDENTIDADE_OK, somenteLeitura: "off" },
      { ...IDENTIDADE_OK, superusuario: true },
      { ...IDENTIDADE_OK, permissoesDeEscrita: 3 },
    ]) {
      const b = new BancoFalso(40, id);
      await expect(executar(opcoes(b))).rejects.toBeInstanceOf(ConexaoNaoELeituraError);
      expect(b.consultasFeitas).toHaveLength(0);
    }
    await expect(garantirLeitura(new BancoFalso(0))).resolves.toBeTruthy();
  });

  it("PsqlBanco recusa qualquer serviço que não seja crm_leitura", () => {
    expect(() => new PsqlBanco("crm_producao")).toThrow(ConexaoNaoELeituraError);
    expect(() => new PsqlBanco("crm_leitura")).not.toThrow();
  });

  it("as 11 consultas versionadas e os SQLs dos sinais passam no lint de leitura e privacidade", () => {
    expect(CONSULTAS.map((c) => c.id)).toEqual(["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11"]);
    for (const c of CONSULTAS) expect(lintSql(c.sql), c.id).toEqual([]);
    expect(lintSinais()).toEqual([]);
  });

  it("o lint recusa escrita e colunas proibidas, mesmo derivadas", () => {
    const ruins = [
      "UPDATE messages SET x = 1",
      "SELECT length(m.content) FROM messages m",
      "SELECT md5(a.message) FROM automation_logs a",
      "SELECT a.payload FROM automation_logs a",
      "SELECT t.\"inboundText\" FROM ai_simple_turn_logs t",
      "SELECT count(*) FROM ai_simple_turn_logs t WHERE t.reply LIKE 'x%'",
      "SELECT count(*) FROM ai_simple_turn_logs t WHERE length(t.prompt) > 3",
      "SELECT c.\"waJid\" FROM conversations c",
      "SELECT m.\"sendError\" FROM messages m",
      "SELECT t.error FROM ai_simple_turn_logs t",
      "SELECT ct.name FROM contacts ct",
      "SELECT count(*) FROM contacts WHERE email LIKE '%@x'",
      "SELECT 1; DELETE FROM messages",
      "COPY messages TO '/tmp/x'",
    ];
    for (const sql of ruins) expect(lintSql(sql), sql).not.toEqual([]);
    expect(lintSql("SELECT count(*) FROM messages m WHERE m.\"sendError\" LIKE 'no_org_channel%'")).toEqual([]);
    expect(lintSql("SELECT avg((t.error IS NOT NULL)::int) FROM ai_simple_turn_logs t")).toEqual([]);
  });

  it("uma consulta fora das regras impede a execução inteira", async () => {
    const ruim = { ...CONSULTAS[0], sql: "-- id: M1\nSELECT m.content FROM messages m" };
    const b = new BancoFalso(40);
    await expect(executar(opcoes(b, { consultas: [ruim, ...CONSULTAS.slice(1)] }))).rejects.toThrow(/privacidade/);
    expect(b.consultasFeitas).toHaveLength(0);
  });

  it("o relatório em Markdown traz veredito, gatilhos e as 11 verificações, sem texto de mensagem", async () => {
    const r = await executar(opcoes(new BancoFalso(40)));
    const md = paraMarkdown(r);
    // Sem medição de versão e de saúde de todos os serviços o veredito máximo depois da publicação é OBSERVAR.
    expect(md).toContain("## Veredito: OBSERVAR");
    expect(md).toContain("Pendências manuais");
    expect(md).toContain("Alarmes para decisão de uma pessoa");
    expect(md).toContain("Rollback automático apenas para falhas técnicas inequívocas de publicação");
    expect(md).toContain("OBSERVAÇÃO (padrão)");
    expect(md).toContain("2026-12-11 a 2026-12-25");
    for (let i = 1; i <= 11; i++) expect(md).toContain(`M${i}`);
    expect(JSON.parse(JSON.stringify(r)).versao_schema).toBe(2);
  });
});

describe("revisão do PR #424: B1, B2, N1 a N4", () => {
  it("B1: serviço sem medição de saúde (api-public, crm-mcp, leads, baileys, worker sem atividade) impede seguir, mesmo com versão provada", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:distribuicao"] = [{ recente: 0, n_1h: 0, n_24h: 0, ultimo: null }];
    b.respostas["W:campanhas"] = [{ recente: 0, n_1h: 0, n_24h: 0, ultimo: null }];
    const r = await executar(opcoes(b, { provedorVersao: soVersao }));
    expect(r.veredito).toBe("observar");
    const m = r.motivos.join(" ");
    for (const s of ["api-public", "crm-mcp", "worker-leads", "worker-baileys", "worker-campaigns", "worker-distribution"]) expect(m).toContain(`${s}: saúde não verificada`);
    expect(r.motivos.join(" ")).not.toContain("Nenhum alarme");
    expect(r.pendencias_manuais.join(" ")).toContain("Saúde sem medição automática");
  });

  it("B1: declaração explícita de saúde (com boot depois da publicação) NÃO libera, só anota; boot muito anterior à publicação não prova o reinício (observar)", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:distribuicao"] = [{ recente: 0, n_1h: 0, n_24h: 0, ultimo: null }];
    const ok = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", bootEm: "2026-12-15T10:05:00Z" }]))));
    const r = await executar(opcoes(b, { provedorVersao: ok }));
    expect(r.veredito).toBe("observar");
    const dist = r.servicos.find((s) => s.servico === "worker-distribution" && !s.verificacao.startsWith("versão"))!;
    expect(dist.estado).toBe("nao_verificavel");
    expect(dist.detalhe).toContain(ANOTACAO_DECLARADO);
    const velho = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", bootEm: "2026-12-15T09:00:00Z" }]))));
    const r2 = await executar(opcoes(new BancoFalso(40), { provedorVersao: velho }));
    // Boot de uma hora antes: sem prova de reinício (não verificável), nunca "voltar".
    expect(r2.veredito).toBe("observar");
    expect(r2.servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("versão"))!.estado).toBe("nao_verificavel");
  });

  it("B1: declaração de saúde nunca troca um alarme medido por ok", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:automacoes"] = [{ recente: 0, n_1h: 0, n_24h: 100, ultimo: "2026-12-15T05:00:00" }];
    const r = await executar(opcoes(b));
    expect(r.servicos.find((s) => s.servico === "worker-automations" && !s.verificacao.startsWith("versão"))!.estado).toBe("alarme");
  });

  it("B2: entrada da Cruzeiro EaD zerada com base de 150 não é ok e G2 não fica 'não atingido'", async () => {
    const b = new BancoFalso(40);
    b.respostas.M4 = [
      { org: "Cruzeiro EaD", direction: "in", agora: 0, semana_passada: 150 },
      { org: "Cruzeiro EaD", direction: "out", agora: 400, semana_passada: 410 },
      { org: "Cruzeiro Comercial", direction: "in", agora: 700, semana_passada: 720 },
      { org: "Dna Work", direction: "in", agora: 260, semana_passada: 250 },
    ];
    const r = await executar(opcoes(b));
    const m4 = verificacao(r, "M4");
    expect(m4.estado).toBe("nao_verificavel");
    expect(m4.linhas.find((l) => l.chave === "Cruzeiro EaD|in")!.estado).toBe("nao_verificavel");
    const g2 = r.gatilhos_rollback.find((g) => g.id === "G2")!;
    expect(g2.situacao).toBe("nao_avaliavel");
    expect(g2.evidencia).toContain("Cruzeiro EaD|in");
    expect(r.veredito).toBe("observar");
    expect(r.motivos.join(" ")).toContain("Gatilho G2 não avaliável");
  });

  it("B2: org principal sem nenhuma linha de entrada também não é avaliada; queda real de outra org ainda aciona G2", async () => {
    const b = new BancoFalso(40);
    b.respostas.M4 = [
      { org: "Cruzeiro Comercial", direction: "in", agora: 100, semana_passada: 720 },
      { org: "Dna Work", direction: "in", agora: 260, semana_passada: 250 },
    ];
    const r = await executar(opcoes(b));
    const g2 = r.gatilhos_rollback.find((g) => g.id === "G2")!;
    expect(g2.situacao).toBe(true);
    expect(r.veredito).toBe("observar");
  });

  it("B2: --janela-m4 amplia só o M4; o G2 só vale com a janela completa", async () => {
    const b = new BancoFalso(40);
    b.respostas.M4 = [
      { org: "Cruzeiro EaD", direction: "in", agora: 10, semana_passada: 600 },
      { org: "Cruzeiro Comercial", direction: "in", agora: 700, semana_passada: 720 },
      { org: "Dna Work", direction: "in", agora: 260, semana_passada: 250 },
    ];
    const r = await executar(opcoes(b, { janelas: { M4: "2 hours" } }));
    expect(verificacao(r, "M4").janela).toBe("2 hours");
    expect(verificacao(r, "M5").janela).toBe("30 minutes");
    expect(r.gatilhos_rollback.find((g) => g.id === "G2")!.situacao).toBe("pendente");
    const depois = await executar(opcoes(b, { janelas: { M4: "2 hours" } }).banco instanceof BancoFalso ? opcoes(Object.assign(new BancoFalso(130), { respostas: b.respostas }), { janelas: { M4: "2 hours" } }) : opcoes(b));
    expect(depois.gatilhos_rollback.find((g) => g.id === "G2")!.situacao).toBe(true);
    await expect(executar(opcoes(b, { janelas: { M5: "2 hours" } }))).rejects.toBeInstanceOf(UsoInvalidoError);
    await expect(executar(opcoes(b, { janelas: { M4: "5 minutes" } }))).rejects.toBeInstanceOf(UsoInvalidoError);
  });

  it("N1: 1 erro em 29 turnos (3,4%) não aciona G3 nem alarme; 5 erros acionam", async () => {
    const b = new BancoFalso(40);
    const ag = (erros: number, turnos: number) => [{ org: "Cruzeiro EaD", agente: "149c50", turnos, pct_transf: 26, ...ERROS(0, 0, erros), p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: turnos, turnos_60: turnos * 2, turnos_semana_passada_60: turnos * 2, hora_brt: 10 }];
    b.respostas.M5 = ag(1, 29);
    let r = await executar(opcoes(b));
    expect(verificacao(r, "M5").estado).toBe("ok");
    expect(r.gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe(false);
    b.respostas.M5 = ag(3, 40);
    r = await executar(opcoes(b));
    expect(verificacao(r, "M5").estado).toBe("alarme");
    expect(r.gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe(false);
    b.respostas.M5 = ag(5, 40);
    r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe(true);
  });

  it("N1: queda do total só aciona G3 com base de 100 e confirmação em 60 min", async () => {
    const b = new BancoFalso(70);
    const ag = (turnos: number, sp: number, t60: number, sp60: number) => [{ org: "Cruzeiro EaD", agente: "149c50", turnos, pct_transf: 26, ...ERROS(0, 0, 0), p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: sp, turnos_60: t60, turnos_semana_passada_60: sp60, hora_brt: 10 }];
    b.respostas.M5 = ag(50, 395, 300, 600); // 30 min caiu, 60 min não
    let r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe(false);
    expect(verificacao(r, "M5").estado).toBe("alarme");
    b.respostas.M5 = ag(40, 20, 10, 50); // base pequena: não julga
    r = await executar(opcoes(b));
    expect(verificacao(r, "M5").linhas.find((l) => l.chave === "TOTAL|todos")).toBeUndefined();
    b.respostas.M5 = ag(50, 395, 200, 600); // 30 e 60 min caíram mais de 50%
    r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe(true);
    const cedo = new BancoFalso(40);
    cedo.respostas.M5 = b.respostas.M5;
    expect((await executar(opcoes(cedo))).gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe("pendente");
  });

  it("N2: falha de passo de envio de WhatsApp em automação, desproporcional à base, aciona G1 (indicador indireto)", async () => {
    const b = new BancoFalso(40);
    b.respostas.M2 = [{ org: "Dna Work", status: "FAILED_HANDLED", agora: 12, base_janela: 0.3, envio_agora: 12, envio_base_janela: 0.3 }];
    let r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G1")!.situacao).toBe(true);
    expect(r.gatilhos_rollback.find((g) => g.id === "G1")!.evidencia).toContain("indicador indireto");
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_humanos[0]).toMatchObject({ id: "G1", base: "0.3 por janela (7 dias)" });
    b.respostas.M2 = [{ org: "Dna Work", status: "FAILED_HANDLED", agora: 6, base_janela: 0.3, envio_agora: 6, envio_base_janela: 0.3 }];
    r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G1")!.situacao).toBe(false);
    expect(verificacao(r, "M2").estado).toBe("alarme");
    // Org com base alta (campanha em massa) não dispara pela mesma contagem.
    b.respostas.M2 = [{ org: "Cruzeiro Comercial", status: "FAILED_HANDLED", agora: 40, base_janela: 14, envio_agora: 40, envio_base_janela: 14 }];
    r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G1")!.situacao).toBe(false);
  });

  it("N4: pós-rollback para alvo sem o #407 com M6 = 0 e eventos na janela completa vira atenção; M6 > 0 confirma a volta", async () => {
    const b = new BancoFalso(45);
    b.respostas.M6 = [{ cruzados: 0, total: 500 }];
    let r = await executar(opcoes(b, { modo: "pos-rollback", alvoMantem407: false }));
    expect(verificacao(r, "M6").estado).toBe("atencao");
    expect(r.veredito).toBe("observar");
    expect(r.motivos.join(" ")).toContain("M6 em atenção");
    b.respostas.M6 = [{ cruzados: 60, total: 500 }];
    r = await executar(opcoes(b, { modo: "pos-rollback", alvoMantem407: false }));
    expect(verificacao(r, "M6").estado).toBe("ok");
    b.respostas.M6 = [{ cruzados: 0, total: 0 }];
    r = await executar(opcoes(b, { modo: "pos-rollback", alvoMantem407: false }));
    expect(verificacao(r, "M6").estado).toBe("nao_verificavel");
    // Sem alvo informado NÃO é mais referência: é não verificável (oitava conferência P1).
    b.respostas.M6 = [{ cruzados: 0, total: 500 }];
    r = await executar(opcoes(b, { modo: "pos-rollback" }));
    expect(verificacao(r, "M6").estado).toBe("nao_verificavel");
  });
});

// ---------------------------------------------------------------------------
// Política de 11/12/2026 e quinta conferência: no modo padrão não há nenhum caminho automático de voltar
// ---------------------------------------------------------------------------
/** Fila do webhook da Meta parada: 150 eventos recebidos depois do início da publicação sem processar há mais de 15 min e nenhum processado em 20 min (PROPOSTO: >= 100). */
const PARADO = vivo({ atrasados: 150, atrasados_pos_limite: 150, processados_20min: 0, maduros_20min: 30 });
/** Zero atividade em 20 min, sem fila atrasada: só alarme para uma pessoa. */
const SEM_ATIVIDADE = [{ recente: 0, n_1h: 0, n_24h: 100, ultimo: "2026-12-15T05:00:00" }];
const servico = (r: Awaited<ReturnType<typeof executar>>, nome: string, inicio: string) => r.servicos.find((s) => s.servico === nome && s.verificacao.startsWith(inicio))!;

describe("política: nenhum caminho automático de voltar; leitura que falhou nunca dá seguir", () => {
  it("versão diferente DECLARADA: nunca voltar, sempre alarme em destaque", async () => {
    const fixa = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: s === "api" ? "f4fd2c96ef23" : SHA, fonte: "teste", saude: "ok", bootEm: "2026-12-15T10:05:00Z" }]))));
    const c = await executar(opcoes(new BancoFalso(40), { provedorVersao: fixa }));
    expect(c.veredito).toBe("observar");
    expect(c.alarmes_destacados.join(" ")).toContain('"api"');
  });

  it("declaração de ciclo de quedas (log) com data válida e API ok: observar com alarme em destaque, nunca voltar", async () => {
    const decl = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: s === "worker-etl" ? "ciclo_de_quedas" : "ok", bootEm: "2026-12-15T10:05:00Z" }]))));
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: decl }));
    // Declaração nunca muda o estado: continua o da medição (ok); o alarme em destaque é que impede seguir.
    expect(servico(r, "worker-etl", "contacts.createdAt")).toMatchObject({ estado: "ok", declaradoPorPessoa: true, cicloDeclarado: true });
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.join(" ")).toContain("ciclo de quedas DECLARADO por pessoa");
  });

  it("falha de monitoramento persistente nunca vira voltar: não verificável e observar", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = new ErroBanco("timeout", "outro");
    b.respostas["W:whatsapp"] = new ErroBanco("permission denied for table messages", "permissao");
    const r = await executar(opcoes(b, { provedorVersao: soVersao, fetcher: fetcherFalso({ saude: { status: 503, corpo: "" }, revisao: new Error("ETIMEDOUT") }) }));
    expect(r.veredito).toBe("observar");
    expect(servico(r, "frontend", "GET /api/app-revision").estado).toBe("nao_verificavel");
  });

  it("linha de base nunca repete a leitura nem dá voltar", async () => {
    const b = new BancoFalso(0);
    b.respostas["W:meta"] = PARADO;
    const r = await executar(opcoes(b, { modo: "linha-de-base", publicadoEm: null, provedorVersao: null }));
    expect(r.veredito).toBe("observar");
  });

});

describe("política: alarmes por métrica e modo explícito", () => {
  it("o padrão é observação, com a data de início, o fim (14 dias) e as frases do dono no JSON e no relatório", async () => {
    const r = await executar(opcoes(new BancoFalso(40)));
    expect(r.politica).toMatchObject({ modo_metricas: "observacao", observacao_inicio: "2026-12-11", observacao_fim: "2026-12-25" });
    expect(r.politica.frases[0]).toContain("Rollback automático apenas para falhas técnicas inequívocas de publicação");
    expect(r.politica.frases[1]).toContain("14 dias de observação");
    expect(fimDaObservacao("2026-12-20")).toBe("2027-01-03");
    const md = paraMarkdown(await executar(opcoes(new BancoFalso(40), { observacaoInicio: "2026-12-20" })));
    expect(md).toContain("2026-12-20 a 2027-01-03");
    expect(md).toContain("Nenhum alarme por métrica");
  });

  it("todos os gatilhos G1 a G5 são alarme humano no padrão e só o modo antigo explícito os transforma em voltar", async () => {
    const casos: Array<[string, (b: BancoFalso) => void, number]> = [
      ["G1", (b) => (b.respostas.M1 = [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 2 }]), 40],
      ["G2", (b) => (b.respostas.M4 = [{ org: "Cruzeiro EaD", direction: "in", agora: 100, semana_passada: 500 }]), 40],
      ["G3", (b) => (b.respostas.M5 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 100, pct_transf: 26, ...ERROS(0, 0, 6), p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: 100, turnos_60: 200, turnos_semana_passada_60: 200, hora_brt: 10 }]), 40],
      ["G4", (b) => (b.respostas.M8 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 1700, transf_conferencia: 45, reserva_prometeu_equipe: 0, sem_destino: 0, pct_transf: 30 }]), 1440],
      ["G5", (b) => (b.respostas.M3 = [{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: 30, total: 900, pct: 3.3, falhas_60: 60, total_60: 1800, pct_60: 3.3, base_pct: 0.62 }]), 70],
    ];
    for (const [id, monta, min] of casos) {
      const b = new BancoFalso(min);
      monta(b);
      const modo = min === 1440 ? "pos-24h" : "pos-30min";
      const novo = await executar(opcoes(b, { modo }));
      expect(novo.veredito, id).toBe("observar");
      expect(novo.alarmes_humanos.map((a) => a.id), id).toContain(id);
      const a = novo.alarmes_humanos.find((x) => x.id === id)!;
      expect(a.medido.length, id).toBeGreaterThan(0);
      expect(a.base.length, id).toBeGreaterThan(0);
      expect(a.alvo, id).toMatch(/Voltar a [0-9a-f]{8}/);
      expect(novo.motivos.join(" ")).toContain("ALARME para decisão de uma pessoa");
      const antigo = await executar(opcoes(b, { modo, modoMetricas: "rollback-por-metrica" }));
      expect(antigo.veredito, id).toBe("voltar");
    }
  });

  it("o relatório lista cada alarme com medido, base e alvo sugerido", async () => {
    const b = new BancoFalso(70);
    b.respostas.M3 = [{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: 30, total: 900, pct: 3.3, falhas_60: 60, total_60: 1800, pct_60: 3.3, base_pct: 0.62 }];
    const md = paraMarkdown(await executar(opcoes(b)));
    const secao = md.slice(md.indexOf("## Alarmes para decisão de uma pessoa"), md.indexOf("## Gatilhos por métrica"));
    expect(secao).toContain("G5: falha de envio: atendimento (Cruzeiro EaD)");
    expect(secao).toContain("3.30% em 30 min (30 de 900)");
    expect(secao).toContain("0.62% (7 dias, mesma categoria)");
    expect(secao).toContain("Voltar a f4fd2c96");
  });
});

describe("M3: atendimento separado de campanhas e modelos", () => {
  const linhaM3 = (categoria: string, falhas: number, total: number, base: number, f60 = falhas, t60 = total) => ({ org: "Cruzeiro Comercial", categoria, falhas, total, pct: Math.round((10000 * falhas) / total) / 100, falhas_60: f60, total_60: t60, pct_60: Math.round((10000 * f60) / t60) / 100, base_pct: base });

  it("atendimento: abaixo do piso de 8 falhas não alarma mesmo com taxa alta; com 8 e taxa acima de 2x a base, alarma", async () => {
    const b = new BancoFalso(70);
    b.respostas.M3 = [linhaM3("atendimento", 7, 40, 0.32)];
    let r = await executar(opcoes(b));
    expect(verificacao(r, "M3").estado).toBe("atencao");
    expect(r.alarmes_humanos).toEqual([]);
    b.respostas.M3 = [linhaM3("atendimento", 8, 40, 0.32)];
    r = await executar(opcoes(b));
    expect(verificacao(r, "M3").estado).toBe("alarme");
    expect(r.alarmes_humanos[0].rotulo).toContain("atendimento");
    // Piso atingido, mas a taxa está dentro de 2x a base: não alarma.
    b.respostas.M3 = [linhaM3("atendimento", 8, 3000, 0.32)];
    expect(verificacao(await executar(opcoes(b)), "M3").estado).not.toBe("alarme");
  });

  it("campanhas e modelos: informativo (referência) mesmo com falha alta; alarme só com 3x a base e 50 falhas", async () => {
    const b = new BancoFalso(70);
    b.respostas.M3 = [linhaM3("campanhas_modelos", 40, 100, 9.5)];
    let r = await executar(opcoes(b));
    expect(verificacao(r, "M3").linhas[0].estado).toBe("referencia");
    expect(r.alarmes_humanos).toEqual([]);
    expect(efetivo(r)).toBe("seguir");
    b.respostas.M3 = [linhaM3("campanhas_modelos", 60, 150, 9.5)];
    r = await executar(opcoes(b));
    expect(verificacao(r, "M3").linhas[0].estado).toBe("alarme");
    expect(r.alarmes_humanos[0].rotulo).toContain("campanhas e modelos");
    expect(r.veredito).toBe("observar");
  });

  it("cada categoria tem linha, base e alarme próprios, e a taxa de modelos não contamina o atendimento", async () => {
    const b = new BancoFalso(70);
    b.respostas.M3 = [linhaM3("atendimento", 2, 400, 0.32), linhaM3("campanhas_modelos", 200, 900, 9.5)];
    const r = await executar(opcoes(b));
    const chaves = verificacao(r, "M3").linhas.map((l) => `${l.chave}:${l.estado}`);
    expect(chaves).toEqual(["Cruzeiro Comercial|atendimento:ok", "Cruzeiro Comercial|campanhas_modelos:referencia"]);
    expect(verificacao(r, "M3").linhas.map((l) => l.detalhes.base_pct)).toEqual([0.32, 9.5]);
    expect(r.alarmes_humanos).toHaveLength(0);
  });

  it("regras compartilhadas com a calibração dão o mesmo resultado", () => {
    expect(julgarFalhaEnvio("atendimento", 8, 40, 20, 0.32)).toBe("alarme");
    expect(julgarFalhaEnvio("atendimento", 4, 40, 10, 0.32)).toBe("ok");
    expect(julgarFalhaEnvio("campanhas_modelos", 10, 20, 50, 9.5)).toBe("referencia");
  });

  it("M3 só consulta contagem por sendStatus e messageType (sem sendError nem content)", () => {
    const m3 = CONSULTAS.find((c) => c.id === "M3")!;
    expect(lintSql(m3.sql)).toEqual([]);
    expect(m3.sql).toContain('m."messageType" = \'template\'');
    expect(m3.sql.replace(/--[^\n]*/g, "")).not.toMatch(/sendError|content/);
  });
});

describe("M5: erro da IA classificado por código", () => {
  const linhaM5 = (previstos: number, provedor: number, aplicacao: number, turnos = 100) => [{ org: "Cruzeiro EaD", agente: "149c50", turnos, pct_transf: 26, ...ERROS(previstos, provedor, aplicacao), p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: turnos, turnos_60: turnos * 2, turnos_semana_passada_60: turnos * 2, hora_brt: 10 }];

  it("erro previsto (limit_turns e equivalentes) fica fora do alarme, por maior que seja", async () => {
    const b = new BancoFalso(70);
    b.respostas.M5 = linhaM5(40, 0, 0);
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M5").estado).toBe("ok");
    expect(r.alarmes_humanos).toEqual([]);
    expect(verificacao(r, "M5").linhas[0].detalhes.erros_previstos).toBe(40);
  });

  it("falha do provedor e regressão da aplicação são alarmes distintos, cada um com a sua contagem", async () => {
    const b = new BancoFalso(70);
    b.respostas.M5 = linhaM5(0, 6, 0);
    let r = await executar(opcoes(b));
    expect(r.alarmes_humanos.map((a) => a.rotulo)).toEqual(["falha do provedor (Cruzeiro EaD/149c50)"]);
    expect(r.alarmes_humanos[0].notaAlvo).toContain("provedor");
    expect(r.alarmes_humanos[0].alvo).toContain("65a98635");
    b.respostas.M5 = linhaM5(0, 0, 6);
    r = await executar(opcoes(b));
    expect(r.alarmes_humanos.map((a) => a.rotulo)).toEqual(["regressão da aplicação (Cruzeiro EaD/149c50)"]);
    expect(r.alarmes_humanos[0].notaAlvo).toBeUndefined();
    // As classes não se somam: 3 de cada (2 x 3% mas nenhuma chega a 5) alarmam como estado, sem alarme de decisão.
    b.respostas.M5 = linhaM5(0, 3, 3);
    r = await executar(opcoes(b));
    expect(verificacao(r, "M5").estado).toBe("alarme");
    expect(r.alarmes_humanos).toEqual([]);
    expect(julgarErroIa(2, 100)).toBe("atencao");
    expect(julgarErroIa(3, 19)).toBe("ok");
  });

  it("o lint aceita error só em IS NULL ou IN/NOT IN com lista constante, nunca o valor", () => {
    const base = (cond: string) => `SELECT count(*) FILTER (WHERE ${cond}) AS n FROM ai_simple_turn_logs t`;
    expect(lintSql(base("t.error IN ('llm_error', 'llm_timeout')"))).toEqual([]);
    expect(lintSql(base("t.error IS NOT NULL AND t.error NOT IN ('limit_turns')"))).toEqual([]);
    for (const ruim of ["t.error = 'llm_error'", "t.error LIKE 'llm%'", "t.error IN (SELECT 'x')", "length(t.error) > 3"]) expect(lintSql(base(ruim)), ruim).not.toEqual([]);
    expect(lintSql("SELECT t.error FROM ai_simple_turn_logs t")).not.toEqual([]);
    expect(lintSql("SELECT t.error IN ('a') FROM ai_simple_turn_logs t").length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Modo calibracao
// ---------------------------------------------------------------------------
class BancoCalibracao implements Banco {
  chamadas: Array<{ sql: string; vars?: Record<string, string> }> = [];
  constructor(
    private m3: Row[],
    private m5: Row[],
    private id: IdentidadeBanco = IDENTIDADE_OK,
  ) {}
  async identidade() {
    return this.id;
  }
  async consultar(sql: string, vars?: Record<string, string>): Promise<Row[]> {
    this.chamadas.push({ sql, vars });
    if (sql.includes("FROM messages")) return this.m3;
    if (sql.includes("FROM ai_simple_turn_logs")) return this.m5;
    throw new Error("consulta inesperada");
  }
}

describe("modo calibracao (somente leitura)", () => {
  it("conta, por empresa e dia, os alarmes de atendimento, campanhas e modelos, provedor e aplicação", async () => {
    const banco = new BancoCalibracao(
      [
        { org: "Cruzeiro EaD", categoria: "atendimento", dia: "2026-12-08", total: 60, falhas: 10, base_pct: 0.62 },
        { org: "Cruzeiro EaD", categoria: "atendimento", dia: "2026-12-08", total: 40, falhas: 9, base_pct: 0.62 },
        { org: "Cruzeiro EaD", categoria: "atendimento", dia: "2026-12-09", total: 4000, falhas: 8, base_pct: 0.62 },
        { org: "Dna Work", categoria: "campanhas_modelos", dia: "2026-12-08", total: 200, falhas: 90, base_pct: 9.5 },
        { org: "Dna Work", categoria: "campanhas_modelos", dia: "2026-12-08", total: 200, falhas: 40, base_pct: 9.5 },
      ],
      [
        { org: "Cruzeiro EaD", dia: "2026-12-08", turnos: 100, erros_provedor: 7, erros_aplicacao: 0 },
        { org: "Cruzeiro EaD", dia: "2026-12-09", turnos: 100, erros_provedor: 0, erros_aplicacao: 4 },
        { org: "Cruzeiro EaD", dia: "2026-12-09", turnos: 10, erros_provedor: 0, erros_aplicacao: 4 },
      ],
    );
    const r = await calibrar(banco, 14);
    expect(r.alarmes["Cruzeiro EaD"]["2026-12-08"]).toEqual({ atendimento: 2, campanhas_modelos: 0, provedor: 1, aplicacao: 0 });
    expect(r.alarmes["Cruzeiro EaD"]["2026-12-09"]).toEqual({ atendimento: 0, campanhas_modelos: 0, provedor: 0, aplicacao: 1 });
    expect(r.alarmes["Dna Work"]["2026-12-08"]).toEqual({ atendimento: 0, campanhas_modelos: 1, provedor: 0, aplicacao: 0 });
    expect(banco.chamadas.every((c) => c.vars?.dias === "14")).toBe(true);
    const md = calibracaoParaMarkdown(r);
    expect(md).toContain("## Cruzeiro EaD");
    expect(md).toContain("| 2026-12-08 | 2 | 0 | 1 | 0 |");
    expect(md).toContain("| **Total** | **2** | **0** | **1** | **1** |");
  });

  it("sem alarmes, diz isso; dias fora de 1 a 60 são recusados; conexão que não é de leitura nada executa", async () => {
    expect(calibracaoParaMarkdown(await calibrar(new BancoCalibracao([], []), 7))).toContain("Nenhum alarme no período");
    for (const d of [0, 61, 1.5]) await expect(calibrar(new BancoCalibracao([], []), d)).rejects.toThrow(/--dias/);
    const ruim = new BancoCalibracao([], [], { ...IDENTIDADE_OK, somenteLeitura: "off" });
    await expect(calibrar(ruim, 14)).rejects.toBeInstanceOf(ConexaoNaoELeituraError);
    expect(ruim.chamadas).toHaveLength(0);
  });

  it("os SQLs da calibração passam no lint de leitura e privacidade e só levam o número de dias", () => {
    expect(lintSql(SQL_CALIBRACAO_M3)).toEqual([]);
    expect(lintSql(SQL_CALIBRACAO_M5)).toEqual([]);
    expect(SQL_CALIBRACAO_M5).toContain("'llm_error'");
    expect(SQL_CALIBRACAO_M3).toContain(":'dias'");
  });
});

describe("linha de comando", () => {
  const rodar = (...args: string[]) => spawnSync("npx", ["tsx", join(fileURLToPath(new URL(".", import.meta.url)), "verificar-publicacao.ts"), ...args], { encoding: "utf8", timeout: 60_000 });

  it("recusa parâmetros inválidos com status 3, antes de tocar no banco", () => {
    const comum = ["--modo", "pos-30min", "--sha", "abcf6a06", "--publicado-em", "2026-12-15T10:00:00Z"];
    for (const [args, texto] of [
      [[...comum, "--gatilhos-metricas", "xyz"], "--gatilhos-metricas"],
      [[...comum, "--observacao-inicio", "ontem"], "--observacao-inicio"],
      [["--modo", "calibracao", "--dias", "0"], "--dias"],
    ] as Array<[string[], string]>) {
      const r = rodar(...args);
      expect(r.status, args.join(" ")).toBe(3);
      expect(r.stderr).toContain(texto);
    }
  });
});

// ---------------------------------------------------------------------------
// Reconferência independente do PR #424 (head 684b6b42)
// ---------------------------------------------------------------------------
describe("reconferência B1: saúde da API, falha de leitura e declaração", () => {
  const apiSaude = (r: Awaited<ReturnType<typeof executar>>) => r.servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("GET"))!;
  const ALARME_API = "API não respondeu: verificar agora";

  it("503 com JSON degraded ou draining é leitura VÁLIDA de serviço não saudável (alarme, não falha de monitoramento), mas nunca técnica", async () => {
    for (const status of ["degraded", "draining"]) {
      const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: { status: 503, corpo: JSON.stringify({ status }) } }) }));
      expect(apiSaude(r), status).toMatchObject({ estado: "alarme", dominio: "saude" });
      expect(apiSaude(r).falhaDeLeitura, status).toBeUndefined();
      expect(apiSaude(r).detalhe).toContain(`status=${status}`);
    }
  });

  it("degraded persistente sem causa identificada não dá voltar, mesmo com declaração de saúde ok (a prova de banco está nos testes da terceira reconferência)", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: { status: 503, corpo: '{"status":"degraded"}' } }) }));
    expect(r.veredito).toBe("observar");
  });

  it("API que não pôde ser lida (503 sem JSON, 502, timeout, rede, corpo ilegível, status desconhecido) NUNCA dá seguir nem voltar, mesmo com declaração de saúde ok", async () => {
    const falhas = [{ status: 503, corpo: "" }, { status: 503, corpo: "<html>no available server</html>" }, { status: 502, corpo: '{"status":"ok"}' }, { status: 502, corpo: '{"status":"degraded"}' }, { status: 504, corpo: "" }, { status: 200, corpo: "<html>" }, { status: 200, corpo: '{"status":"manutencao"}' }, { status: 503, corpo: '{"status":"ok"}' }, new Error("ECONNREFUSED"), new Error("This operation was aborted")];
    for (const falha of falhas) {
      // `declaracoes` declara saude ok para todos os serviços, inclusive a api.
      const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: falha }) }));
      const rotulo = falha instanceof Error ? falha.message : `${falha.status} ${falha.corpo}`;
      expect(r.veredito, rotulo).toBe("observar");
      expect(apiSaude(r).estado, rotulo).toBe("nao_verificavel");
      expect(apiSaude(r).declaradoPorPessoa, rotulo).toBeUndefined();
      expect(r.alarmes_destacados, rotulo).toEqual([ALARME_API]);
      expect(r.motivos.join(" "), rotulo).toContain(ALARME_API);
      expect(paraMarkdown(r), rotulo).toContain(ALARME_API);
    }
  });

  it("a API fora do ar também dá observar com alarme na linha de base (nunca seguir)", async () => {
    const r = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: null, fetcher: fetcherFalso({ saude: new Error("ETIMEDOUT") }) }));
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados).toEqual([ALARME_API]);
  });

  it("falha de leitura da revisão do frontend nunca dá seguir, nem na linha de base, e a declaração não a cobre", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ revisao: { status: 503, corpo: "" } }), provedorVersao: provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "teste", saude: "ok" }])), frontend: { sha: SHA, fonte: "teste", saude: "ok" } })) }));
    expect(r.veredito).toBe("observar");
    expect(r.servicos.find((s) => s.servico === "frontend")!.estado).toBe("nao_verificavel");
    const base = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: null, fetcher: fetcherFalso({ revisao: new Error("aborted") }) }));
    expect(base.veredito).toBe("observar");
  });

  it("a declaração de saúde só anota, e só em serviço SEM medição possível: o estado continua não verificável e fica marcada como declarada por pessoa", async () => {
    const r = await executar(opcoes(new BancoFalso(40)));
    expect(r.veredito).toBe("observar");
    for (const nome of ["api-public", "crm-mcp", "worker-leads", "worker-baileys"]) {
      const s = r.servicos.find((x) => x.servico === nome && !x.verificacao.startsWith("versão"))!;
      expect(s, nome).toMatchObject({ estado: "nao_verificavel", declaradoPorPessoa: true, semMedicao: true });
      expect(s.detalhe, nome).toContain(ANOTACAO_DECLARADO);
    }
    // Serviço com medição boa ou ruim não é tocado pela declaração.
    expect(r.servicos.find((s) => s.servico === "worker-automations" && s.verificacao.startsWith("automation_logs"))!.declaradoPorPessoa).toBeUndefined();
  });

  it("combinação de falhas de leitura (API, frontend, consultas, workers): nunca seguir; sem falha técnica, nunca voltar", async () => {
    const apis = [undefined, { status: 503, corpo: "" }, new Error("aborted")];
    const frontends = [undefined, { status: 502, corpo: "" }, new Error("ECONNRESET")];
    const workers: Array<Resposta | undefined> = [undefined, new ErroBanco("timeout", "outro"), new ErroBanco("permission denied for table messages", "permissao")];
    for (const api of apis) {
      for (const fe of frontends) {
        for (const w of workers) {
          for (const prov of [null, soVersao, declaracoes]) {
            if (!api && !fe && !w) continue; // tudo medido sem falha: declarar ou não é irrelevante, só faltam as medições que a ferramenta não tem (efetivo seria seguir)
            const b = new BancoFalso(40);
            if (w) b.respostas["W:whatsapp"] = w;
            const r = await executar(opcoes(b, { fetcher: fetcherFalso({ saude: api, revisao: fe }), provedorVersao: prov }));
            const rotulo = JSON.stringify([!!api, !!fe, !!w, prov === null ? "nenhuma" : prov === soVersao ? "so versao" : "completa"]);
            expect(efetivo(r), rotulo).not.toBe("seguir");
            expect(r.veredito, rotulo).not.toBe("voltar");
          }
        }
      }
    }
  });
});

describe("reconferência N1: zero atividade, fila parada e saídas pendentes são só alarme humano", () => {
  const direto = ["W:meta", "W:whatsapp", "W:automacoes"];

  it("zero atividade de qualquer worker direto (IA fora, interruptor geral, 20 min sem eventos da Meta): alarme e observar", async () => {
    for (const chave of direto) {
      const b = new BancoFalso(40);
      b.respostas[chave] = SEM_ATIVIDADE;
      const r = await executar(opcoes(b));
      const item = r.servicos.find((s) => s.estado === "alarme" && !s.verificacao.startsWith("versão"))!;
      expect(item, chave).toMatchObject({ estado: "alarme", dominio: "sinal_de_vida" });
      expect(item.detalhe, chave).toContain("sem atividade");
      expect(r.veredito, chave).toBe("observar");
    }
  });

  it("todos os workers diretos sem atividade ao mesmo tempo continuam sendo só alarme: nunca voltar", async () => {
    const b = new BancoFalso(40);
    for (const chave of direto) b.respostas[chave] = SEM_ATIVIDADE;
    const r = await executar(opcoes(b));
    expect(r.veredito).toBe("observar");
    expect(r.servicos.filter((s) => s.estado === "alarme").length).toBe(3);
  });

  it("worker-whatsapp: pendentes antigas nunca são falha técnica (fila parada e envio retido pelo freio têm a mesma contagem): alarme destacado, nunca voltar", async () => {
    for (const resp of [
      // Freio ligado (ou consumidor parado): 25 pendentes e zero envios em 20 min.
      [{ recente: 0, n_1h: 0, n_24h: 300, ultimo: "2026-12-15T09:00:00", pendentes_antigas: 25 }],
      [{ recente: 0, n_1h: 0, n_24h: 300, ultimo: "2026-12-15T09:00:00", pendentes_antigas: 20 }],
      // Com saída recente: também alarme para pessoa.
      vivo({ pendentes_antigas: 40 }),
    ]) {
      const b = new BancoFalso(40);
      b.respostas["W:whatsapp"] = resp;
      const r = await executar(opcoes(b));
      const w = servico(r, "worker-whatsapp", "messages");
      expect(w.estado).toBe("alarme");
      expect(r.veredito).toBe("observar");
      expect(r.alarmes_destacados.join(" ")).toContain("freio de envio proativo");
      expect(r.alarmes_destacados.join(" ")).toContain("consumidor parado");
      expect(r.motivos.join(" ")).toContain("ALARME:");
      expect(paraMarkdown(r)).toContain("**ALARME:");
    }
    // Abaixo do limite: atenção, sem alarme destacado.
    const b = new BancoFalso(40);
    b.respostas["W:whatsapp"] = [{ recente: 0, n_1h: 0, n_24h: 300, ultimo: "2026-12-15T09:00:00", pendentes_antigas: 19 }];
    const r = await executar(opcoes(b));
    expect(r.alarmes_destacados.join(" ")).not.toContain("freio");
    expect(r.veredito).toBe("observar");
  });

  it("segunda reconferência N1: com o freio de envio proativo ligado, 25 pendentes e zero envios em 20 min não dá voltar, e o alarme diz as duas causas e o que conferir", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:whatsapp"] = [{ recente: 0, n_1h: 0, n_24h: 300, ultimo: "2026-12-15T09:00:00", pendentes_antigas: 25 }];
    const r = await executar(opcoes(b));
    expect(r.veredito).not.toBe("voltar");
    const alarme = r.alarmes_destacados.join(" ");
    for (const trecho of ["consumidor parado", "freio de envio proativo", "Conferir"]) expect(alarme).toContain(trecho);
    expect(servico(r, "worker-whatsapp", "messages").detalhe).toContain("25 saída(s) pendente(s)");
  });
});

describe("reconferência N2: declaração de versão por relógio ou digitação não dá voltar", () => {
  const declarar = (extra: (s: string) => Record<string, unknown>) => provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", ...extra(s) }]))));
  const BOOT_DEPOIS = "2026-12-15T10:05:00Z";
  const versao = (r: Awaited<ReturnType<typeof executar>>, nome: string) => r.servicos.find((s) => s.servico === nome && s.verificacao.startsWith("versão"))!;
  const antes = (min: number) => new Date(PUBLICADO.getTime() - min * 60_000).toISOString();

  it("boot poucos segundos ou até 10 min antes do momento da publicação (serviço da primeira rodada) é aceito", async () => {
    for (const min of [0.1, 5, 9.9]) {
      const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar(() => ({ bootEm: antes(min) })) }));
      expect(declaracaoAceita(versao(r, "api")), `${min} min`).toBe(true);
      expect(efetivo(r), `${min} min`).toBe("seguir");
    }
  });

  it("boot mais de 10 min antes é 'sem prova de reinício': não verificável, observar; nunca voltar", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar(() => ({ bootEm: antes(10.5) })) }));
    expect(versao(r, "api")).toMatchObject({ estado: "nao_verificavel", bloqueiaSeguir: true });
    expect(versao(r, "api").detalhe).toContain("sem prova de reinício");
    expect(r.veredito).toBe("observar");
    expect(r.pendencias_manuais.join(" ")).toContain("Sem prova de versão");
  });

  it("a tolerância é parâmetro e o início da publicação, quando informado, é a referência", async () => {
    const boot = antes(15);
    const prov = declarar(() => ({ bootEm: boot }));
    // Padrão (10 min): 15 min antes não vale; com 20 min vale; com início 8 min antes do fim e tolerância 10 (limite 18 min antes) vale.
    expect(declaracaoRecusada(versao(await executar(opcoes(new BancoFalso(40), { provedorVersao: prov })), "api"))).toBe(true);
    expect(declaracaoAceita(versao(await executar(opcoes(new BancoFalso(40), { provedorVersao: prov, toleranciaBootMin: 20 })), "api"))).toBe(true);
    const inicio = new Date(PUBLICADO.getTime() - 8 * 60_000);
    expect(declaracaoAceita(versao(await executar(opcoes(new BancoFalso(40), { provedorVersao: prov, inicioPublicacao: inicio })), "api"))).toBe(true);
    expect(declaracaoRecusada(versao(await executar(opcoes(new BancoFalso(40), { provedorVersao: prov, inicioPublicacao: inicio, toleranciaBootMin: 5 })), "api"))).toBe(true);
    // Tolerância zero: boot 1 s antes já não prova.
    const um = declarar(() => ({ bootEm: new Date(PUBLICADO.getTime() - 1000).toISOString() }));
    expect(declaracaoRecusada(versao(await executar(opcoes(new BancoFalso(40), { provedorVersao: um, toleranciaBootMin: 0 })), "api"))).toBe(true);
    await expect(executar(opcoes(new BancoFalso(40), { toleranciaBootMin: -1 }))).rejects.toThrow(UsoInvalidoError);
    await expect(executar(opcoes(new BancoFalso(40), { inicioPublicacao: new Date(PUBLICADO.getTime() + 60_000) }))).rejects.toThrow(UsoInvalidoError);
  });

  it("SHA declarado que não é hexadecimal de 8 a 40 caracteres é não verificável (nunca falha técnica)", async () => {
    for (const ruim of [SHA.slice(0, 7), "abcf6a0z", "latest", "", SHA + "0", " "]) {
      const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar((s) => (s === "api" ? { sha: ruim } : {})) }));
      expect(versao(r, "api").estado, JSON.stringify(ruim)).toBe("nao_verificavel");
      expect(versao(r, "api").detalhe, JSON.stringify(ruim)).toContain("SHA declarado inválido");
      expect(r.veredito, JSON.stringify(ruim)).toBe("observar");
    }
    // Maiúsculas valem; prefixo de 8 caracteres vale.
    const ok = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar(() => ({ sha: SHA.slice(0, 8).toUpperCase() })) }));
    expect(efetivo(ok)).toBe("seguir");
  });

  it("SHA válido e DIFERENTE do esperado, com data válida: alarme em destaque (observar), nunca voltar; o relatório diz que a prova é declarada", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar((s) => (s === "api" ? { sha: "f4fd2c96ef23", bootEm: BOOT_DEPOIS } : {})) }));
    expect(versao(r, "api")).toMatchObject({ estado: "nao_verificavel", declaradoPorPessoa: true });
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.join(" ")).toContain("DECLARADA por pessoa");
    expect(paraMarkdown(r)).toContain("> **ALARME: versão DECLARADA por pessoa em \"api\"");
  });

  it("o arquivo de declarações é relido a cada execução: quem corrigiu o SHA desfaz o alarme na execução seguinte", async () => {
    const dir = mkdtempSync(join(tmpdir(), "decl-"));
    const arq = join(dir, "declaracoes.json");
    const escrever = (shaApi: string) => writeFileSync(arq, JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: s === "api" ? shaApi : SHA, fonte: "teste", saude: "ok", bootEm: "2026-12-15T10:05:00Z" }]))));
    escrever("f4fd2c96ef23");
    const sem = await executar(opcoes(new BancoFalso(40), { provedorVersao: provedorDeCaminho(arq) }));
    expect(sem.veredito).toBe("observar");
    expect(sem.alarmes_destacados.length).toBeGreaterThan(0);
    escrever(SHA);
    const corrigido = await executar(opcoes(new BancoFalso(40), { provedorVersao: provedorDeCaminho(arq) }));
    expect(efetivo(corrigido)).toBe("seguir");
    expect(() => provedorDeCaminho(join(dir, "nao-existe.json"))).toThrow();
  });

  it("revisão do frontend diferente é alarme para pessoa, não voltar do backend", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ revisao: { status: 200, corpo: '{"revision":"d5c70e586e24"}' } }) }));
    const fe = r.servicos.find((s) => s.servico === "frontend")!;
    expect(fe.estado).toBe("alarme");
    expect(r.veredito).toBe("observar");
    expect(r.motivos.join(" ")).toContain("frontend em alarme");
  });
});

describe("reconferência N3 e N4: listas de códigos de erro da IA, lista a lista", () => {
  const turnError = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "../../../src/services/ai-v2/turn-error.ts"), "utf8");
  const m5 = CONSULTAS.find((c) => c.id === "M5")!.sql;

  /** Códigos literais da lista `IN (...)` ou `NOT IN (...)` da coluna `alias` (cada coluna do SQL fica numa linha). */
  function lista(sql: string, alias: string, negada: boolean): string[] {
    const linha = sql.split("\n").filter((l) => !l.trim().startsWith("--")).find((l) => new RegExp(`AS ${alias}\\b`).test(l));
    expect(linha, `coluna ${alias}`).toBeDefined();
    const m = new RegExp(negada ? "NOT IN \\(([^)]*)\\)" : "(?<!NOT )IN \\(([^)]*)\\)").exec(linha!);
    expect(m, `lista de ${alias}`).not.toBeNull();
    return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  }
  const ordenado = (xs: readonly string[]) => [...xs].sort();

  it("a consulta M5 usa EXATAMENTE as listas de cada classe (previsto, provedor, ignorado) e exclui as três da aplicação", () => {
    expect(ordenado(lista(m5, "erros_previstos", false))).toEqual(ordenado(CODIGOS_ERRO_PREVISTO));
    expect(ordenado(lista(m5, "erros_provedor", false))).toEqual(ordenado(CODIGOS_ERRO_PROVEDOR));
    expect(ordenado(lista(m5, "erros_ignorados", false))).toEqual(ordenado(CODIGOS_ERRO_IGNORADO));
    expect(ordenado(lista(m5, "erros_aplicacao", true))).toEqual(ordenado([...CODIGOS_ERRO_PREVISTO, ...CODIGOS_ERRO_PROVEDOR, ...CODIGOS_ERRO_IGNORADO]));
  });

  it("a calibração gera as listas das mesmas constantes", () => {
    expect(ordenado(lista(SQL_CALIBRACAO_M5, "erros_provedor", false))).toEqual(ordenado(CODIGOS_ERRO_PROVEDOR));
    expect(ordenado(lista(SQL_CALIBRACAO_M5, "erros_aplicacao", true))).toEqual(ordenado([...CODIGOS_ERRO_PREVISTO, ...CODIGOS_ERRO_PROVEDOR, ...CODIGOS_ERRO_IGNORADO]));
  });

  it("as classes não se repetem entre si e todo código está na lista fechada de turn-error.ts (CODE_RE)", () => {
    const todos = [...CODIGOS_ERRO_PREVISTO, ...CODIGOS_ERRO_PROVEDOR, ...CODIGOS_ERRO_IGNORADO];
    expect(new Set(todos).size).toBe(todos.length);
    const re = new RegExp(/const CODE_RE = (\/.*\/);/.exec(turnError)![1].slice(1, -1));
    // Os engine_* saem de engineCode (sem passar por CODE_RE, que não aceita o dígito de engine_no_v2_agent): ver o teste de N4.
    for (const c of [...CODIGOS_ERRO_PREVISTO, ...CODIGOS_ERRO_PROVEDOR]) expect(re.test(c), `${c} está em CODE_RE`).toBe(true);
    expect(turnError).toContain('startsWith("limit_")');
  });

  it("N4: a classe 'ignorado' é a lista fixa que o motor trata como turno ignorado (engineCode menos engine_no_response)", () => {
    const doMotor = [...turnError.matchAll(/return "(engine_[a-z0-9_]+)"/g)].map((m) => m[1]);
    expect(doMotor.length).toBeGreaterThan(0);
    expect(ordenado(CODIGOS_ERRO_IGNORADO)).toEqual(ordenado(doMotor));
    expect(turnError).toContain('code.startsWith("engine_") && code !== "engine_no_response"');
    for (const c of ["engine_ai_disabled", "engine_phone_not_allowed", "engine_agent_inactive"]) expect(CODIGOS_ERRO_IGNORADO).toContain(c);
    expect(CODIGOS_ERRO_IGNORADO).not.toContain("engine_no_response");
  });

  it("classificarCodigoErro: previsto, provedor e ignorado ficam fora da aplicação; engine_no_response e valores fora da lista ficam nela", () => {
    expect(classificarCodigoErro("limit_turns")).toBe("previsto");
    expect(classificarCodigoErro("llm_error")).toBe("provedor");
    expect(classificarCodigoErro("rewrite_timeout")).toBe("provedor");
    expect(classificarCodigoErro("engine_ai_disabled")).toBe("ignorado");
    expect(classificarCodigoErro("engine_phone_not_allowed")).toBe("ignorado");
    expect(classificarCodigoErro("engine_agent_inactive")).toBe("ignorado");
    for (const c of ["engine_no_response", "kb_error", "send_failed", "tool_error:knowledge_search", "turn_resumed", "valor_novo"]) expect(classificarCodigoErro(c), c).toBe("aplicacao");
  });

  it("N4: turnos ignorados (IA desligada, agente inativo) não geram alarme de aplicação nem de provedor, e aparecem no detalhe", async () => {
    const b = new BancoFalso(70);
    b.respostas.M5 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 100, pct_transf: 26, ...ERROS(0, 0, 0), erros_ignorados: 60, p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: 100, turnos_60: 200, turnos_semana_passada_60: 200, hora_brt: 10 }];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M5").estado).toBe("ok");
    expect(r.alarmes_humanos).toEqual([]);
    expect(verificacao(r, "M5").linhas[0].detalhes.erros_ignorados).toBe(60);
  });
});

describe("reconferência N5: o lint cobre a coluna error com e sem alias e com aspas", () => {
  const tabela = (corpo: string) => `SELECT ${corpo} FROM ai_simple_turn_logs t`;
  const filtro = (cond: string) => tabela(`count(*) FILTER (WHERE ${cond}) AS n`);

  it("recusa o valor da coluna sem alias, com aspas e com alias entre aspas", () => {
    const ruins = [
      "SELECT error FROM ai_simple_turn_logs",
      'SELECT "error" FROM ai_simple_turn_logs',
      'SELECT t."error" FROM ai_simple_turn_logs t',
      'SELECT "Error" FROM ai_simple_turn_logs',
      "SELECT ERROR AS e FROM ai_simple_turn_logs",
      "SELECT count(*) FROM ai_simple_turn_logs WHERE error = 'x'",
      "SELECT count(*) FROM ai_simple_turn_logs WHERE \"error\" = 'x'",
      "SELECT count(*) FROM ai_simple_turn_logs WHERE error LIKE 'llm%'",
      "SELECT count(*) FROM ai_simple_turn_logs WHERE error <> 'x'",
      "SELECT count(*) FROM ai_simple_turn_logs WHERE length(error) > 3",
      "SELECT count(*) FROM ai_simple_turn_logs WHERE error IN (SELECT 'x')",
      "SELECT count(*) FROM ai_simple_turn_logs WHERE t . error = 'x'",
      "SELECT left(error, 3) FROM ai_simple_turn_logs",
      "SELECT error IS NULL, error FROM ai_simple_turn_logs",
      "SELECT count(*) FROM ai_simple_turn_logs GROUP BY error",
      "SELECT count(*) FROM ai_simple_turn_logs ORDER BY error",
    ];
    for (const sql of ruins) expect(lintSql(sql), sql).toContain("coluna error só pode aparecer em IS [NOT] NULL ou em IN / NOT IN com lista constante de códigos");
  });

  it("aceita nulidade e lista constante, com ou sem alias e com ou sem aspas", () => {
    const boas = [
      filtro("error IS NULL"),
      filtro("error IS NOT NULL"),
      filtro("error IN ('llm_error', 'llm_timeout')"),
      filtro("error NOT IN ('limit_turns')"),
      filtro('"error" IS NOT NULL AND "error" NOT IN (\'limit_turns\')'),
      filtro('t."error" IN (\'llm_error\')'),
      filtro("t.error IS NOT NULL AND t.error NOT IN ('limit_turns', 'llm_error')"),
    ];
    for (const sql of boas) expect(lintSql(sql), sql).toEqual([]);
  });

  it("não confunde outras colunas e apelidos com a coluna error", () => {
    expect(lintSql(tabela('count(*) FILTER (WHERE t.error IN (\'llm_error\')) AS erros_provedor, max(t."latencyMs") AS ultimo_erro_ms'))).toEqual([]);
    expect(lintSql(`SELECT m."sendStatus" FROM messages m WHERE m."sendError" LIKE 'meta%'`)).toEqual([]);
  });

  it("as consultas e os sinais versionados continuam passando", () => {
    for (const c of CONSULTAS) expect(lintSql(c.sql), c.id).toEqual([]);
    expect(lintSinais()).toEqual([]);
    expect(lintSql(SQL_CALIBRACAO_M5)).toEqual([]);
  });
});

describe("reconferência: detalhes (mínimo de campanhas no G5 e calibração)", () => {
  const linhaM3 = (categoria: string, falhas: number, total: number, base: number, f60: number, t60: number) => ({ org: "Cruzeiro Comercial", categoria, falhas, total, pct: Math.round((10000 * falhas) / total) / 100, falhas_60: f60, total_60: t60, pct_60: Math.round((10000 * f60) / t60) / 100, base_pct: base });

  it("G5 de campanhas e modelos usa o mínimo de envios de campanhas (100) no total de 60 min, não o de atendimento (20)", async () => {
    const b = new BancoFalso(70);
    // 30 min: 120 envios, 60 falhas (alarme de linha). 60 min: só 90 envios (dado incoerente de propósito): abaixo de 100, sem G5.
    b.respostas.M3 = [linhaM3("campanhas_modelos", 60, 120, 9.5, 60, 90)];
    let r = await executar(opcoes(b));
    expect(verificacao(r, "M3").linhas[0].estado).toBe("alarme");
    expect(r.alarmes_humanos).toEqual([]);
    expect(r.gatilhos_rollback.find((g) => g.id === "G5")!.situacao).toBe(false);
    // Com 100 ou mais envios em 60 min o G5 sustentado vale.
    b.respostas.M3 = [linhaM3("campanhas_modelos", 60, 120, 9.5, 60, 100)];
    r = await executar(opcoes(b));
    expect(r.alarmes_humanos.map((a) => a.id)).toEqual(["G5"]);
    // Atendimento continua com o mínimo de 20 envios.
    b.respostas.M3 = [linhaM3("atendimento", 8, 40, 0.32, 8, 40)];
    r = await executar(opcoes(b));
    expect(r.alarmes_humanos.map((a) => a.id)).toEqual(["G5"]);
  });

  it("o relatório da calibração diz que conta o alarme de linha (30 min) e não o sustentado, e por isso superestima", async () => {
    const md = calibracaoParaMarkdown({ dias: 14, alarmes: {} });
    expect(md).toContain("alarme de LINHA");
    expect(md).toContain("superestima");
    expect(md).toContain("sustentado");
  });
});

describe("segunda reconferência (head 70873b87): ciclo de quedas e boot ilegível", () => {
  const BOOT_DEPOIS = "2026-12-15T10:05:00Z";
  const antes = (min: number) => new Date(PUBLICADO.getTime() - min * 60_000).toISOString();
  /** Todos os serviços com versão e saúde ok; `extra` troca ou acrescenta a declaração de um serviço (inclusive chaves fora do backend). */
  const declarar = (extra: Record<string, Record<string, unknown>>) =>
    provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", bootEm: BOOT_DEPOIS }])), ...extra }));
  const ciclo = (bootEm?: string) => ({ sha: SHA, fonte: "log de boot", saude: "ciclo_de_quedas", ...(bootEm === undefined ? {} : { bootEm }) });
  const saude = (r: Awaited<ReturnType<typeof executar>>, nome: string) => r.servicos.find((s) => s.servico === nome && !s.verificacao.startsWith("versão"))!;

  it("ciclo de quedas declarado com boot posterior ao limite, em serviço do backend: alarme em destaque e observar, nunca voltar (api e worker)", async () => {
    for (const nome of ["worker-etl", "api", "worker-whatsapp"]) {
      const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar({ [nome]: ciclo(BOOT_DEPOIS) }) }));
      // Declaração não muda estado: o serviço continua como medido (ok); o alarme em destaque nomeia o serviço e impede seguir.
      expect(saude(r, nome), nome).toMatchObject({ estado: "ok", declaradoPorPessoa: true, cicloDeclarado: true });
      expect(r.veredito, nome).toBe("observar");
      expect(r.alarmes_destacados.join(" "), nome).toContain(`"${nome}"`);
    }
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar({ "worker-etl": ciclo(antes(9)) }) }));
    expect(r.veredito).toBe("observar");
  });

  it("ciclo de quedas declarado com data anterior ao limite, sem data ou ilegível: também alarme em destaque (observar), nunca voltar, nunca seguir", async () => {
    for (const quando of [antes(24 * 60), antes(10.5), "2026-12-14T10:00:00Z", undefined, "", "ontem de manhã", "2026-13-45T99:00:00Z"]) {
      const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar({ "worker-etl": ciclo(quando) }) }));
      const e = saude(r, "worker-etl");
      expect(e.estado, String(quando)).toBe("ok");
      expect(e.cicloDeclarado, String(quando)).toBe(true);
      expect(r.veredito, String(quando)).toBe("observar");
      expect(r.alarmes_destacados.join(" "), String(quando)).toContain('"worker-etl"');
    }
  });

  it("ciclo sem prova não troca um alarme medido por não verificável", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:automacoes"] = [{ recente: 0, n_1h: 0, n_24h: 100, ultimo: "2026-12-15T05:00:00" }];
    const r = await executar(opcoes(b, { provedorVersao: declarar({ "worker-automations": ciclo(antes(60)) }) }));
    expect(saude(r, "worker-automations").estado).toBe("alarme");
    expect(r.veredito).toBe("observar");
  });

  it("ciclo declarado não esconde o alarme medido do mesmo serviço: os dois alarmes em destaque aparecem", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:whatsapp"] = vivo({ pendentes_antigas: 30 });
    const r = await executar(opcoes(b, { provedorVersao: declarar({ "worker-whatsapp": ciclo(BOOT_DEPOIS) }) }));
    const destaques = saude(r, "worker-whatsapp").alarmeDestacado ?? "";
    expect(destaques).toContain("pendentes");
    expect(destaques).toContain("ciclo de quedas DECLARADO");
    expect(r.veredito).toBe("observar");
  });

  it("chave 'frontend' com ciclo de quedas no arquivo não dá voltar do backend: alarme para pessoa", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar({ frontend: ciclo(BOOT_DEPOIS) }) }));
    const fe = r.servicos.find((s) => s.servico === "frontend")!;
    expect(fe.estado).toBe("ok");
    expect(fe.alarmeDestacado).toContain("ciclo de quedas DECLARADO");
    expect(fe.alarmeDestacado).toContain("não é serviço do backend, não é rollback do backend");
    expect(r.veredito).toBe("observar");
    expect(r.motivos.join(" ")).toContain("ALARME: ciclo de quedas DECLARADO por pessoa em \"frontend\"");
  });

  it("ciclo de quedas na linha de base (sem momento de publicação) é alarme para pessoa, nunca voltar", async () => {
    const r = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: declarar({ "worker-etl": ciclo(BOOT_DEPOIS) }) }));
    expect(saude(r, "worker-etl")).toMatchObject({ estado: "ok", cicloDeclarado: true });
    expect(r.alarmes_destacados.join(" ")).toContain("ciclo de quedas DECLARADO");
    expect(r.veredito).toBe("observar");
  });

  it("data de boot ilegível com SHA válido e diferente é não verificável: nunca voltar", async () => {
    for (const bootEm of ["ontem de manhã", "2026-13-45T99:00:00Z", "10h05", "não sei"]) {
      const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar({ api: { sha: "f4fd2c96ef23", fonte: "log de boot", saude: "ok", bootEm } }) }));
      const v = r.servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("versão"))!;
      expect(v.estado, bootEm).toBe("nao_verificavel");
      expect(v.detalhe, bootEm).toContain("ilegível");
      expect(r.veredito, bootEm).toBe("observar");
    }
    // Com data legível e posterior ao limite, SHA diferente também NÃO dá voltar: é alarme em destaque (declaração não é prova inequívoca).
    const ok = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar({ api: { sha: "f4fd2c96ef23", fonte: "log de boot", saude: "ok", bootEm: BOOT_DEPOIS } }) }));
    expect(ok.veredito).toBe("observar");
    expect(ok.alarmes_destacados.join(" ")).toContain('"api"');
  });
});

describe("regra geral da política (varredura de combinações)", () => {
  const ciclo = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: s === "worker-etl" ? "ciclo_de_quedas" : "ok", bootEm: "2026-12-15T10:05:00Z" }]))));
  const shaErrado = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: s === "crm-mcp" ? "f4fd2c96ef23" : SHA, fonte: "log", saude: "ok", bootEm: "2026-12-15T10:05:00Z" }]))));

  it("nenhuma métrica (G1 a G5 atingidos) e nenhuma falha de monitoramento ou de declaração produz voltar no modo padrão", async () => {
    const metricas: Array<Record<string, Resposta>> = [
      {},
      { M1: [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 30 }] },
      { M4: [{ org: "Cruzeiro EaD", direction: "in", agora: 100, semana_passada: 500 }] },
      { M5: [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 100, pct_transf: 26, ...ERROS(0, 20, 20), p95_ms: 9000, transf_conferencia: 30, turnos_semana_passada: 100, turnos_60: 200, turnos_semana_passada_60: 200, hora_brt: 10 }] },
      { M3: [{ org: "Cruzeiro Comercial", categoria: "atendimento", falhas: 50, total: 100, pct: 50, falhas_60: 90, total_60: 200, pct_60: 45, base_pct: 0.3 }] },
      { M1: new ErroBanco("canceling statement due to statement timeout", "outro"), M3: new ErroBanco("permission denied", "permissao") },
    ];
    const meta = (atrasados: number, pos: number, processados: number, maduros = 30) => vivo({ atrasados, atrasados_pos_limite: pos, processados_20min: processados, maduros_20min: maduros });
    const workers: Array<Record<string, Resposta>> = [
      {},
      { "W:meta": SEM_ATIVIDADE, "W:whatsapp": SEM_ATIVIDADE, "W:automacoes": SEM_ATIVIDADE },
      { "W:meta": new ErroBanco("timeout", "outro"), "W:automacoes": new ErroBanco("denied", "permissao") },
      { "W:meta": vivo({ atrasados: 99 }), "W:whatsapp": vivo({ pendentes_antigas: 40 }) },
      // Fila da Meta com atrasados que a ferramenta não consegue atribuir à publicação: antigos, ou com o worker processando, ou sem tráfego.
      { "W:meta": meta(150, 0, 500) },
      { "W:meta": meta(150, 150, 40) },
      { "W:meta": meta(150, 150, 0, 0) },
      // Fila parada de verdade (a ferramenta não distingue worker parado de Redis que impediu a API de enfileirar): alarme, nunca voltar.
      { "W:meta": PARADO },
    ];
    const apis = [undefined, { status: 503, corpo: "" }, new Error("aborted"), { status: 503, corpo: '{"status":"degraded"}' }, { status: 503, corpo: '{"status":"draining"}' }, { status: 503, corpo: JSON.stringify({ status: "degraded", db: { ok: true }, redis: { ok: false } }) }];
    const frontends = [undefined, { status: 200, corpo: '{"revision":"d5c70e586e24"}' }, new Error("ECONNRESET")];
    const provedores = [null, soVersao, declaracoes, declarar_ruim("abcf6a0"), declarar_ruim("latest"), ciclo, shaErrado, cicloAntigo, cicloSemData, cicloFrontend, bootIlegivel, shaSemData, bootFuturo, bootSemFuso, cicloFuturo, cicloSemFuso];
    let n = 0;
    let seguiu = 0;
    for (const [im, m] of metricas.entries()) for (const [iw, w] of workers.entries()) for (const [ia, api] of apis.entries()) for (const [ife, fe] of frontends.entries()) for (const [ip, prov] of provedores.entries()) {
      const b = new BancoFalso(70);
      Object.assign(b.respostas, m, w);
      const r = await executar(opcoes(b, { fetcher: fetcherFalso({ saude: api, revisao: fe }), provedorVersao: prov }));
      const rotulo = JSON.stringify([im, iw, ia, ife, ip]);
      // Regra 1 (decisão do dono): no modo padrão NENHUMA combinação dá "voltar", nem a fila da Meta parada de verdade com a API saudável.
      expect(r.veredito, rotulo).not.toBe("voltar");
      // Regra 2: leitura que falhou, serviço ruim, métrica em alarme ou declaração com defeito nunca dá "seguir". Só a combinação toda boa
      // (índice 0 em cada eixo e arquivo sem defeito ou ausente: a declaração boa não libera nada, só falta a medição) pode seguir, e
      // o veredito REAL nunca é seguir (decisão do dono de 12/12/2026: sem medição completa o máximo é observar).
      const tudoBom = im === 0 && iw === 0 && ia === 0 && ife === 0 && (prov === null || prov === soVersao || prov === declaracoes);
      expect(r.veredito, rotulo).not.toBe("seguir");
      if (!tudoBom) expect(efetivo(r), rotulo).not.toBe("seguir");
      if (efetivo(r) === "seguir") seguiu++;
      n++;
    }
    expect(n).toBe(metricas.length * workers.length * apis.length * frontends.length * provedores.length);
    // A varredura não é vazia: só a combinação toda boa (com arquivo ausente, só de versão ou completo) seguiria se houvesse medição.
    expect(seguiu).toBe(3);
    // 13.824 execuções: em runner lento o limite padrão de 5 s não basta.
  }, 120_000);

  const arquivo = (extra: Record<string, Record<string, unknown>>) => provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: "ok" }])), ...extra }));
  const cicloAntigo = arquivo({ "worker-etl": { sha: SHA, fonte: "log", saude: "ciclo_de_quedas", bootEm: "2026-12-14T10:00:00Z" } });
  const cicloSemData = arquivo({ "worker-etl": { sha: SHA, fonte: "log", saude: "ciclo_de_quedas" } });
  const cicloFrontend = arquivo({ frontend: { sha: SHA, fonte: "log", saude: "ciclo_de_quedas", bootEm: "2026-12-15T10:05:00Z" } });
  const bootIlegivel = arquivo({ api: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok", bootEm: "ontem" } });
  const shaSemData = arquivo({ api: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok" } });
  const bootFuturo = arquivo({ api: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok", bootEm: "2026-12-16T10:05:00Z" } });
  const bootSemFuso = arquivo({ api: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok", bootEm: "2026-12-15T10:05:00" } });
  const cicloFuturo = arquivo({ "worker-etl": { sha: SHA, fonte: "log", saude: "ciclo_de_quedas", bootEm: "2026-12-16T10:05:00Z" } });
  const cicloSemFuso = arquivo({ "worker-etl": { sha: SHA, fonte: "log", saude: "ciclo_de_quedas", bootEm: "2026-12-15T10:05:00" } });

  function declarar_ruim(sha: string) {
    return provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: s === "api" ? sha : SHA, fonte: "log", saude: "ok" }]))));
  }

});

// ---------------------------------------------------------------------------
// Terceira reconferência (head f5cc1e4f): "voltar" só com PROVA POSITIVA, DATADA, POSTERIOR ao início da publicação e ATRIBUÍVEL
// ---------------------------------------------------------------------------
describe("terceira reconferência: fila da Meta (órfãos de queda anterior e dependência externa)", () => {
  /** Linha do sinal da Meta: `pos_limite` = não processados recebidos DEPOIS do limite; `processados` = processados entre os recebidos em 20 min. */
  const meta = (o: { atrasados: number; pos_limite: number; processados: number; maduros?: number }) =>
    vivo({ atrasados: o.atrasados, atrasados_pos_limite: o.pos_limite, processados_20min: o.processados, maduros_20min: o.maduros ?? 30 });
  const itemMeta = (r: Awaited<ReturnType<typeof executar>>) => servico(r, "worker-meta-webhook", "v_meta_status_events");
  const ALARME_META = "eventos da Meta sem processar";

  it("150 atrasados ANTIGOS (anteriores à publicação) com o worker processando: nunca voltar; alarme em destaque para pessoa", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = meta({ atrasados: 150, pos_limite: 0, processados: 500 });
    const r = await executar(opcoes(b));
    expect(itemMeta(r).estado).toBe("alarme");
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.join(" ")).toContain(ALARME_META);
    expect(r.alarmes_destacados.join(" ")).toContain("órfãos de uma queda anterior");
  });

  it("150 atrasados antigos e ZERO processados: sem prova de que são da publicação (são anteriores ao limite): nunca voltar", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = meta({ atrasados: 150, pos_limite: 0, processados: 0 });
    const r = await executar(opcoes(b));
    expect(r.veredito).toBe("observar");
  });

  it("150 atrasados RECENTES (depois do limite) com o worker processando: nunca voltar", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = meta({ atrasados: 150, pos_limite: 150, processados: 40 });
    const r = await executar(opcoes(b));
    expect(itemMeta(r)).toMatchObject({ estado: "alarme" });
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.join(" ")).toContain(ALARME_META);
  });

  it("99 recentes, ou 100 recentes mas sem nenhum evento recente para o worker ter processado (sem tráfego): sem prova, nunca voltar", async () => {
    for (const linha of [meta({ atrasados: 99, pos_limite: 99, processados: 0 }), meta({ atrasados: 100, pos_limite: 100, processados: 0, maduros: 0 })]) {
      const b = new BancoFalso(40);
      b.respostas["W:meta"] = linha;
      const r = await executar(opcoes(b));
      expect(r.veredito).toBe("observar");
    }
  });

  it("sem o relógio do banco não há limite para provar que o evento é da publicação: sem prova", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = meta({ atrasados: 150, pos_limite: 150, processados: 0 });
    const consultar = b.consultar.bind(b);
    b.consultar = async (sql: string) => {
      if (/SELECT now\(\)/.test(sql)) throw new ErroBanco("timeout", "outro");
      return consultar(sql);
    };
    // O banco falso devolve a linha pronta; o que importa é a consulta enviada: sem relógio, "depois do limite" vale 0 (sem prova).
    await executar(opcoes(b, { agora: () => new Date(AGORA_DB(40)) }));
    const sql = b.consultasFeitas.find((q) => q.includes("atrasados_pos_limite"))!;
    expect(sql).toMatch(/\n\s*0 AS atrasados_pos_limite/);
    expect(sql).not.toContain("seconds");
  });
});

describe("terceira reconferência: data de boot (sem data, futuro, sem fuso, formato)", () => {
  const BOOT_DEPOIS = "2026-12-15T10:05:00Z";
  const DIFERENTE = "f4fd2c96ef23";
  const declarar = (extra: Record<string, Record<string, unknown>>) =>
    provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", bootEm: BOOT_DEPOIS }])), ...extra }));
  const diferente = (bootEm?: string) => declarar({ api: { sha: DIFERENTE, fonte: "log de boot", saude: "ok", ...(bootEm === undefined ? { bootEm: undefined } : { bootEm }) } });
  const ciclo = (bootEm?: string) => declarar({ "worker-etl": { sha: SHA, fonte: "log de boot", saude: "ciclo_de_quedas", ...(bootEm === undefined ? {} : { bootEm }) } });
  const versao = (r: Awaited<ReturnType<typeof executar>>, nome = "api") => r.servicos.find((s) => s.servico === nome && s.verificacao.startsWith("versão"))!;
  const nuncaVoltar = async (provedor: ReturnType<typeof declarar>, rotulo: string, minDepois = 40) => {
    const r = await executar(opcoes(new BancoFalso(minDepois), { provedorVersao: provedor }));
    expect(r.veredito, rotulo).toBe("observar");
    return r;
  };

  it("SHA válido e diferente SEM data de boot: sem prova (arquivo antigo é indistinguível de serviço que não atualizou); nunca voltar", async () => {
    for (const bootEm of [undefined, "", "   "]) {
      const r = await nuncaVoltar(diferente(bootEm), JSON.stringify(bootEm));
      expect(versao(r).estado).toBe("nao_verificavel");
      expect(versao(r).bloqueiaSeguir).toBe(true);
      expect(versao(r).detalhe).toContain("sem data de boot");
      expect(r.alarmes_destacados.join(" "), JSON.stringify(bootEm)).toContain("difere da esperada");
    }
    // Como string pura (sem objeto) o arquivo também não tem data.
    await nuncaVoltar(provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: "ok", bootEm: BOOT_DEPOIS }])), api: DIFERENTE })), "string pura");
  });

  it("SHA igual ao esperado sem data de boot é aceito como declaração (sem alarme), mas NÃO prova a versão: não verificável com a anotação", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: soVersao }));
    expect(declaracaoAceita(versao(r))).toBe(true);
  });

  it("data de boot no FUTURO (depois do agora do banco mais a margem): sem prova, para versão, ciclo de quedas e declaração de saúde", async () => {
    const futuro = ["2026-12-15T10:45:00Z", "2026-12-16T10:05:00Z", "2027-12-15T10:05:00Z"];
    for (const f of futuro) {
      const v = await nuncaVoltar(diferente(f), `versão ${f}`);
      expect(versao(v).estado).toBe("nao_verificavel");
      expect(versao(v).detalhe).toContain("futuro");
      const c = await nuncaVoltar(ciclo(f), `ciclo ${f}`);
      expect(c.servicos.find((s) => s.servico === "worker-etl" && !s.verificacao.startsWith("versão"))!.detalhe).toContain("futuro");
      // SHA igual com data no futuro também não prova a versão nem a saúde.
      const ok = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar({ api: { sha: SHA, fonte: "log", saude: "ok", bootEm: f } }) }));
      expect(versao(ok).estado, f).toBe("nao_verificavel");
      expect(ok.veredito, f).toBe("observar");
    }
  });

  it("a margem do relógio é pequena e parametrizada: 1 min à frente do banco ainda vale (margem padrão 2 min), 3 min não", async () => {
    const dentro = await executar(opcoes(new BancoFalso(40), { provedorVersao: diferente("2026-12-15T10:41:00Z") }));
    expect(versaoDiferenteComBoot(versao(dentro))).toBe(true);
    expect(dentro.veredito).toBe("observar");
    const fora = await executar(opcoes(new BancoFalso(40), { provedorVersao: diferente("2026-12-15T10:43:00Z") }));
    expect(declaracaoRecusada(versao(fora))).toBe(true);
    const larga = await executar(opcoes(new BancoFalso(40), { provedorVersao: diferente("2026-12-15T10:43:00Z"), margemRelogioMin: 5 }));
    expect(versaoDiferenteComBoot(versao(larga))).toBe(true);
  });

  it("data de boot SEM fuso: ilegível em qualquer fuso da máquina, nunca voltar (e o resultado não muda com o fuso)", async () => {
    const original = process.env.TZ;
    try {
      for (const tz of ["UTC", "America/Sao_Paulo", "Asia/Tokyo"]) {
        process.env.TZ = tz;
        for (const bootEm of ["2026-12-15T10:05:00", "2026-12-15 10:05:00", "2026-12-15T10:05"]) {
          const v = await nuncaVoltar(diferente(bootEm), `${tz} versão ${bootEm}`);
          expect(versao(v).estado, `${tz} ${bootEm}`).toBe("nao_verificavel");
          expect(versao(v).detalhe, `${tz} ${bootEm}`).toContain("fuso");
          const c = await nuncaVoltar(ciclo(bootEm), `${tz} ciclo ${bootEm}`);
          expect(c.servicos.find((s) => s.servico === "worker-etl" && !s.verificacao.startsWith("versão"))!.detalhe, `${tz} ${bootEm}`).toContain("fuso");
        }
        // Com fuso explícito, o mesmo instante vale em qualquer máquina.
        for (const bootEm of ["2026-12-15T10:05:00Z", "2026-12-15T07:05:00-03:00", "2026-12-15T19:05:00+09:00"]) {
          const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: diferente(bootEm) }));
          expect(versaoDiferenteComBoot(versao(r)), `${tz} ${bootEm}`).toBe(true);
          expect(r.veredito, `${tz} ${bootEm}`).toBe("observar");
        }
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("formatos aceitos só com Z ou ±hh:mm e data de calendário real (dia 45, mês 13, hora 24 e fuso fora da faixa são ilegíveis)", async () => {
    // 2026-11-45 seria 2026-12-15 (a data da publicação) numa leitura frouxa: só passa pelo motivo certo se a data for recusada por não existir.
    const frouxa = await nuncaVoltar(diferente("2026-12-15T10:05:00Z"), "controle");
    expect(versaoDiferenteComBoot(versao(frouxa))).toBe(true);
    const inexistente = await nuncaVoltar(diferente("2026-11-45T10:05:00Z"), "2026-11-45");
    expect(versao(inexistente).estado).toBe("nao_verificavel");
    expect(versao(inexistente).detalhe).toContain("inexistente no calendário");
    for (const bootEm of ["2026-11-45T10:05:00Z", "2026-13-01T10:05:00Z", "2026-12-15T24:00:00Z", "2026-12-15T10:05:00+25:00", "2026-12-15T10:05:00+0300", "12/15/2026 10:05", "Tue, 15 Dec 2026 10:05:00 GMT", "1765793100"]) {
      const r = await nuncaVoltar(diferente(bootEm), bootEm);
      expect(versao(r).estado, bootEm).toBe("nao_verificavel");
    }
  });

  it("sem o relógio do banco não há como conferir data no futuro: sem prova", async () => {
    const b = new BancoFalso(40);
    const consultar = b.consultar.bind(b);
    b.consultar = async (sql: string) => {
      if (/SELECT now\(\)/.test(sql)) throw new ErroBanco("timeout", "outro");
      return consultar(sql);
    };
    const r = await executar(opcoes(b, { provedorVersao: diferente(BOOT_DEPOIS), agora: () => new Date(AGORA_DB(40)) }));
    expect(r.veredito).not.toBe("voltar");
  });

  it("SHA esperado inválido (digitação, menos de 8 caracteres) não prova nada: nunca voltar", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { sha: "abcf6a0", provedorVersao: declarar({}) }));
    expect(versao(r).estado).toBe("nao_verificavel");
    expect(versao(r).detalhe).toContain("esperado");
    expect(r.veredito).toBe("observar");
  });

  it("linha de comando: --publicado-em e --inicio-publicacao sem fuso são recusados (status 3), pois dependeriam do fuso da máquina", () => {
    const rodar = (...args: string[]) => spawnSync("npx", ["tsx", join(fileURLToPath(new URL(".", import.meta.url)), "verificar-publicacao.ts"), ...args], { encoding: "utf8", timeout: 60_000 });
    for (const [flag, valor] of [["--publicado-em", "2026-12-15T10:00:00"], ["--inicio-publicacao", "2026-12-15 09:50"]]) {
      const r = rodar("--modo", "pos-30min", "--sha", "abcf6a06", "--publicado-em", flag === "--publicado-em" ? valor : "2026-12-15T10:00:00Z", ...(flag === "--inicio-publicacao" ? [flag, valor] : []));
      expect(r.status, flag).toBe(3);
      expect(r.stderr, flag).toContain("fuso");
    }
  });
});

describe("terceira reconferência: /api/health degraded e draining", () => {
  const SEM_CAUSA = { status: 503, corpo: '{"status":"degraded"}' };
  const detalhe = (db: boolean, redis: boolean) => ({ status: 503, corpo: JSON.stringify({ status: "degraded", db: db ? { ok: true, latencyMs: 3 } : { ok: false, error: "x" }, redis: redis ? { ok: true, latencyMs: 2 } : { ok: false, error: "y" } }) });
  const api = (r: Awaited<ReturnType<typeof executar>>) => servico(r, "api", "GET /api/health");
  const ALARME_DEGRADADA = "API degradada: dependência externa; voltar a publicação pode não resolver; conferir banco e Redis no provedor e o log da API";

  it("degraded por REDIS (detalhe identifica o Redis): alarme em destaque, nunca voltar", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: detalhe(true, false) }) }));
    expect(api(r)).toMatchObject({ estado: "alarme" });
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados).toContain(ALARME_DEGRADADA);
  });

  it("quinta conferência: degraded por BANCO apenas (detalhe identifica o banco) com a ferramenta alcançando o banco: alarme em destaque, nunca voltar, em qualquer modo", async () => {
    for (const modo of ["pos-30min", "pos-24h", "pos-rollback"] as const) {
      const r = await executar(opcoes(new BancoFalso(40), { modo, fetcher: fetcherFalso({ saude: SAUDE_BANCO }) }));
      expect(r.veredito, modo).toBe("observar");
      expect(api(r), modo).toMatchObject({ estado: "alarme", dominio: "saude" });
      expect(api(r).detalhe, modo).toContain("sem atribuição inequívoca à publicação");
      expect(r.alarmes_destacados, modo).toContain(ALARME_DEGRADADA);
      expect(paraMarkdown(r), modo).toContain("**ALARME: API degradada");
    }
    // A primeira resposta decide: não há segunda leitura.
    const nao = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: [SAUDE_BANCO, { status: 200, corpo: '{"status":"ok"}' }] }) }));
    expect(nao.veredito).toBe("observar");
  });

  it("degraded por banco, mas a ferramenta TAMBÉM não alcança o banco (consulta com erro na mesma leitura): é o banco, não a aplicação; nunca voltar", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:automacoes"] = new ErroBanco("connection refused", "outro");
    const r = await executar(opcoes(b, { fetcher: fetcherFalso({ saude: detalhe(false, true) }) }));
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados).toContain(ALARME_DEGRADADA);
  });

  it("degraded por banco e Redis ao mesmo tempo: Redis é dependência externa, nunca voltar", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: detalhe(false, false) }) }));
    expect(r.veredito).toBe("observar");
  });

  it("degraded SEM causa identificada (resposta pública traz só o status): alarme em destaque, nunca voltar", async () => {
    for (const resp of [SEM_CAUSA, { status: 200, corpo: '{"status":"degraded"}' }, { status: 503, corpo: '{"status":"degraded","db":"x","redis":null}' }]) {
      const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: resp }) }));
      expect(api(r)).toMatchObject({ estado: "alarme" });
      expect(r.veredito, resp.corpo).toBe("observar");
      expect(r.alarmes_destacados, resp.corpo).toContain(ALARME_DEGRADADA);
      expect(paraMarkdown(r)).toContain("**ALARME: API degradada");
    }
  });

  it("draining (com 200 ou 503): alarme em destaque, nunca voltar", async () => {
    for (const saude of [{ status: 503, corpo: '{"status":"draining"}' }, { status: 200, corpo: '{"status":"draining"}' }]) {
      const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude }) }));
      expect(api(r)).toMatchObject({ estado: "alarme" });
      expect(r.veredito).toBe("observar");
      expect(r.alarmes_destacados.join(" ")).toContain("parada graciosa");
    }
  });
});

// ---------------------------------------------------------------------------
// Quarta reconferência (head 0470af59): PROVA DECLARADA POR PESSOA NÃO É PROVA INEQUÍVOCA. Nada do arquivo de declarações dá "voltar".
// ---------------------------------------------------------------------------
describe("quarta reconferência: declaração nunca dá voltar, sempre alarme em destaque", () => {
  const BOOT_DEPOIS = "2026-12-15T10:05:00Z";
  const antes = (min: number) => new Date(PUBLICADO.getTime() - min * 60_000).toISOString();
  const declarar = (extra: Record<string, Record<string, unknown>>) =>
    provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", bootEm: BOOT_DEPOIS }])), ...extra }));
  const versao = (r: Awaited<ReturnType<typeof executar>>, nome: string) => r.servicos.find((s) => s.servico === nome && s.verificacao.startsWith("versão"))!;
  const destaques = (r: Awaited<ReturnType<typeof executar>>) => r.alarmes_destacados.join(" || ");
  /** Uma rodada completa: nunca voltar, veredito observar. */
  const observar = async (provedor: ReturnType<typeof declarar>, extra: Partial<OpcoesExecucao> = {}) => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: provedor, ...extra }));
    expect(r.veredito).toBe("observar");
    return r;
  };
  const ciclo = (bootEm?: string) => ({ sha: SHA, fonte: "log de boot", saude: "ciclo_de_quedas", ...(bootEm === undefined ? {} : { bootEm }) });
  const trocarUmCaractere = (sha: string) => sha.slice(0, 20) + (sha[20] === "0" ? "1" : "0") + sha.slice(21);

  it("N1: ciclo de quedas declarado com data válida e a API respondendo ok: observar com alarme em destaque (o serviço pode estar reiniciando por dependência externa)", async () => {
    for (const nome of ["api", "worker-whatsapp", "worker-etl"]) {
      const r = await observar(declarar({ [nome]: ciclo(BOOT_DEPOIS) }));
      // A saúde da API é medida (HTTP 200 e status ok): o alarme vem só da declaração. Para a própria "api" o item de saúde recebe o alarme.
      if (nome !== "api") expect(r.servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("GET"))!.estado).toBe("ok");
      expect(destaques(r), nome).toContain(`ciclo de quedas DECLARADO por pessoa em "${nome}"`);
      expect(destaques(r), nome).toContain("a decisão é de uma pessoa");
      expect(destaques(r), nome).toContain("Redis em manutenção");
      expect(paraMarkdown(r), nome).toContain(`> **ALARME: ciclo de quedas DECLARADO por pessoa em "${nome}"`);
    }
  });

  it("N2: ciclo que já constava na linha de base não vira voltar depois da publicação, e o alarme diz que ele já existia", async () => {
    const decl = declarar({ "worker-etl": ciclo(BOOT_DEPOIS) });
    const base = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: decl }));
    expect(base.veredito).not.toBe("voltar");
    expect(base.servicos.find((s) => s.servico === "worker-etl" && s.cicloDeclarado)).toBeDefined();
    const r = await observar(decl, { baseline: base });
    expect(destaques(r)).toContain("já constava na linha de base");
    // Sem a linha de base o alarme existe do mesmo jeito, sem a nota.
    const sem = await observar(decl);
    expect(destaques(sem)).toContain('"worker-etl"');
    expect(destaques(sem)).not.toContain("já constava na linha de base");
  });

  it("N3: SHA declarado com UM caractere trocado (hexadecimal válido) dá alarme em destaque, nunca voltar", async () => {
    const trocado = trocarUmCaractere(SHA);
    expect(trocado).not.toBe(SHA);
    const r = await observar(declarar({ "worker-automations": { sha: trocado, fonte: "log de boot", saude: "ok", bootEm: BOOT_DEPOIS } }));
    expect(versaoDiferenteComBoot(versao(r, "worker-automations"))).toBe(true);
    expect(destaques(r)).toContain(`"worker-automations" difere da esperada: declarou ${trocado.slice(0, 8)}, esperado ${SHA.slice(0, 8)}`);
    expect(destaques(r)).toContain("digitados certo");
  });

  it("N3: SHA de OUTRO serviço colado (o do frontend) dá alarme em destaque, nunca voltar", async () => {
    const r = await observar(declarar({ "worker-etl": { sha: SHA_FE, fonte: "log de boot", saude: "ok", bootEm: BOOT_DEPOIS } }));
    expect(versaoDiferenteComBoot(versao(r, "worker-etl"))).toBe(true);
    expect(destaques(r)).toContain(`"worker-etl" difere da esperada: declarou ${SHA_FE.slice(0, 8)}`);
  });

  it("N3: SHA ESPERADO digitado errado (hexadecimal válido): TODOS os serviços diferem, e mesmo assim nunca voltar", async () => {
    const r = await observar(declarar({}), { sha: trocarUmCaractere(SHA) });
    expect(TODOS.every((s) => versaoDiferenteComBoot(versao(r, s)))).toBe(true);
    expect(r.alarmes_destacados.length).toBe(TODOS.length);
  });

  it("SHA diferente com data válida e posterior ao limite: observar com alarme em destaque, com o que foi declarado e para qual serviço", async () => {
    const r = await observar(declarar({ api: { sha: "f4fd2c96ef23", fonte: "log de boot", saude: "ok", bootEm: BOOT_DEPOIS } }));
    expect(versao(r, "api")).toMatchObject({ estado: "nao_verificavel", declaradoPorPessoa: true });
    expect(versaoDiferenteComBoot(versao(r, "api"))).toBe(true);
    expect(destaques(r)).toContain('"api" difere da esperada: declarou f4fd2c96, esperado abcf6a06');
    expect(destaques(r)).toContain("a decisão é de uma pessoa");
    expect(r.motivos.join(" ")).toContain("ALARME: versão DECLARADA por pessoa");
  });

  it("N4: cada caso 'sem prova' sai com alarme em destaque, com o serviço, e não fica misturado às pendências rotineiras", async () => {
    const casos: Array<[string, Record<string, Record<string, unknown>>, string]> = [
      ["SHA diferente sem data", { api: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok", bootEm: undefined } }, 'versão DECLARADA por pessoa em "api" difere'],
      ["SHA diferente com data no futuro", { api: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok", bootEm: "2026-12-16T10:05:00Z" } }, 'em "api"'],
      ["SHA diferente com data sem fuso", { api: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok", bootEm: "2026-12-15T10:05:00" } }, 'em "api"'],
      ["SHA igual com data sem fuso", { api: { sha: SHA, fonte: "log", saude: "ok", bootEm: "2026-12-15T10:05:00" } }, 'sem prova de reinício depois da publicação em "api"'],
      ["SHA igual com boot anterior à publicação (serviço que não reiniciou)", { "worker-etl": { sha: SHA, fonte: "log", saude: "ok", bootEm: antes(60) } }, 'sem prova de reinício depois da publicação em "worker-etl"'],
      ["SHA declarado inválido", { "worker-etl": { sha: "abc", fonte: "log", saude: "ok", bootEm: BOOT_DEPOIS } }, 'sem prova de reinício depois da publicação em "worker-etl"'],
      ["ciclo com data antiga", { "worker-etl": ciclo(antes(24 * 60)) }, 'ciclo de quedas DECLARADO por pessoa em "worker-etl"'],
      ["ciclo sem data", { "worker-etl": ciclo() }, 'ciclo de quedas DECLARADO por pessoa em "worker-etl"'],
      ["ciclo com data no futuro", { "worker-etl": ciclo("2026-12-16T10:05:00Z") }, 'ciclo de quedas DECLARADO por pessoa em "worker-etl"'],
      ["ciclo sem fuso", { "worker-etl": ciclo("2026-12-15T10:05:00") }, 'ciclo de quedas DECLARADO por pessoa em "worker-etl"'],
    ];
    for (const [nome, extra, trecho] of casos) {
      const r = await observar(declarar(extra));
      expect(destaques(r), nome).toContain(trecho);
      expect(paraMarkdown(r), nome).toContain("> **ALARME: ");
    }
    // Saúde sem medição declarada ok com boot anterior à publicação: também sem prova de reinício, em destaque.
    const sa = await observar(declarar({ "crm-mcp": { sha: SHA, fonte: "log", saude: "ok", bootEm: antes(60) } }));
    expect(destaques(sa)).toContain('sem prova de reinício depois da publicação em "crm-mcp"');
  });

  it("sem declaração nenhuma continua pendência rotineira (sem alarme em destaque); na linha de base declarações sem data não geram alarme de reinício", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: null }));
    expect(r.alarmes_destacados).toEqual([]);
    expect(r.pendencias_manuais.join(" ")).toContain("Sem prova de versão");
    const base = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: soVersao }));
    expect(base.alarmes_destacados).toEqual([]);
  });

  it("varredura: nenhuma combinação de declarações dá voltar, em qualquer serviço, com API, métricas e frontend saudáveis", async () => {
    const nomes = [...TODOS, "frontend"];
    const shas = [SHA, trocarUmCaractere(SHA), SHA_FE, "f4fd2c96ef23", "abc", ""];
    const boots = [undefined, BOOT_DEPOIS, antes(60), "2026-12-16T10:05:00Z", "2026-12-15T10:05:00", "2026-11-45T10:05:00Z"];
    const saudes = ["ok", "ciclo_de_quedas", undefined];
    for (const nome of nomes) for (const sha of shas) for (const bootEm of boots) for (const saude of saudes) {
      const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: declarar({ [nome]: { sha, fonte: "log", saude, bootEm } }) }));
      expect(r.veredito, JSON.stringify([nome, sha, bootEm, saude])).not.toBe("voltar");
    }
  });
});

describe("quarta reconferência: fila da Meta só conta eventos COM organização", () => {
  const itemMeta = (r: Awaited<ReturnType<typeof executar>>) => servico(r, "worker-meta-webhook", "v_meta_status_events");
  const linha = (o: Partial<Record<string, number>>) => vivo({ atrasados: 0, atrasados_pos_limite: 0, processados_20min: 0, maduros_20min: 0, sem_org_atrasados: 0, ...o });
  const sqlMeta = async (b: BancoFalso) => {
    await executar(opcoes(b));
    return b.consultasFeitas.find((q) => q.includes("sem_org_atrasados"))!;
  };
  /** As colunas do SELECT: "count(*) FILTER (WHERE ...) AS nome". */
  const coluna = (sql: string, nome: string) => sql.split("\n").find((l) => l.includes(`AS ${nome}`))!;

  it("a consulta da fila filtra organização NÃO nula em atrasados, atrasados_pos_limite, processados e maduros; sem organização é só a contagem à parte", async () => {
    const sql = await sqlMeta(new BancoFalso(40));
    for (const nome of ["atrasados", "atrasados_pos_limite", "processados_20min", "maduros_20min"]) {
      expect(coluna(sql, nome), nome).toContain('"organizationId" IS NOT NULL');
    }
    expect(coluna(sql, "sem_org_atrasados")).toContain('"organizationId" IS NULL');
    expect(coluna(sql, "sem_org_atrasados")).toContain("NOT processed");
    expect(lintSinais()).toEqual([]);
  });

  it("240 eventos SEM organização com pouco tráfego (nenhum com organização): nunca voltar; alarme em destaque para pessoa", async () => {
    const b = new BancoFalso(40);
    // Com o filtro, os órfãos não entram em atrasados nem em maduros: a prova de fila parada não fecha.
    b.respostas["W:meta"] = linha({ sem_org_atrasados: 240 });
    const r = await executar(opcoes(b));
    expect(itemMeta(r)).toMatchObject({ estado: "alarme" });
    expect(itemMeta(r).detalhe).toContain("240 evento(s) SEM organização");
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.join(" ")).toContain("SEM organização acumulados");
    expect(r.alarmes_destacados.join(" ")).toContain("não são fila parada");
  });

  it("eventos sem organização abaixo do piso: só a contagem informativa, sem alarme em destaque nem observar por eles", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = linha({ sem_org_atrasados: 49, maduros_20min: 30, processados_20min: 30 });
    const r = await executar(opcoes(b));
    expect(itemMeta(r).estado).toBe("ok");
    expect(itemMeta(r).detalhe).toContain("49 evento(s) SEM organização");
    expect(r.alarmes_destacados).toEqual([]);
    expect(efetivo(r)).toBe("seguir");
    const piso = new BancoFalso(40);
    piso.respostas["W:meta"] = linha({ sem_org_atrasados: 50, maduros_20min: 30, processados_20min: 30 });
    const rp = await executar(opcoes(piso));
    expect(rp.alarmes_destacados.join(" ")).toContain("SEM organização acumulados");
    expect(rp.veredito).toBe("observar");
  });

  it("sem órfãos a fila parada continua sendo a única fonte de voltar medida: sem tráfego com organização (maduros = 0) não prova nada", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = linha({ atrasados: 150, atrasados_pos_limite: 150, processados_20min: 0, maduros_20min: 0, sem_org_atrasados: 240 });
    const r = await executar(opcoes(b));
    expect(r.veredito).toBe("observar");
  });
});

// ---------------------------------------------------------------------------
// Quinta conferência (head 65e6347f): a fila da Meta NUNCA liga falha técnica. Decisão do dono: se a atribuição à publicação não é
// inequívoca, a recomendação automática de rollback vira ALARME EM DESTAQUE. Sondas S1 e S2 reproduzidas com a SQL real num Postgres local.
// ---------------------------------------------------------------------------
describe("quinta conferência: fila da Meta sem processar é sempre alarme em destaque, nunca voltar", () => {
  const ALARME_FRASE = "fila da Meta sem processar depois da publicação: worker parado OU a API não conseguiu enfileirar (Redis); a ferramenta não distingue; conferir o worker-meta-webhook e o Redis agora";
  const linha = (o: Partial<Record<string, number>>) => vivo({ atrasados: 0, atrasados_pos_limite: 0, processados_20min: 0, maduros_20min: 0, sem_org_atrasados: 0, ...o });
  const itemMeta = (r: Awaited<ReturnType<typeof executar>>) => servico(r, "worker-meta-webhook", "v_meta_status_events");

  it("S1: Redis em manutenção até 1 min atrás, 4 eventos por minuto, nenhum evento novo desde então: observar com o alarme em destaque e os números medidos, nunca voltar", async () => {
    const b = new BancoFalso(40);
    // 37 min de publicação a 4 eventos por minuto: 148 não processados depois do limite; nenhum processado; 72 recebidos "maduros" (2 a 20 min atrás).
    b.respostas["W:meta"] = linha({ atrasados: 148, atrasados_pos_limite: 148, processados_20min: 0, maduros_20min: 72 });
    for (const modo of ["pos-30min", "pos-24h"] as const) {
      const r = await executar(opcoes(b, { modo }));
      expect(r.veredito, modo).toBe("observar");
      expect(itemMeta(r), modo).toMatchObject({ estado: "alarme" });
      expect(r.alarmes_destacados.some((a) => a.startsWith(ALARME_FRASE)), modo).toBe(true);
      // Números medidos no próprio alarme.
      const alarme = r.alarmes_destacados.find((a) => a.startsWith(ALARME_FRASE))!;
      expect(alarme, modo).toContain("148 eventos com organização");
      expect(alarme, modo).toContain("0 processados entre os 72 recebidos maduros");
      expect(r.motivos.join(" "), modo).toContain("ALARME: fila da Meta sem processar depois da publicação");
      expect(paraMarkdown(r), modo).toContain(`> **ALARME: ${ALARME_FRASE}`);
      expect(JSON.stringify(r)).not.toContain('"tecnica"');
    }
  });

  it("S2: Redis que responde ao PING mas recusa escrita (API 'ok', banco com os mesmos números): a mesma leitura, observar com o alarme em destaque", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = linha({ atrasados: 150, atrasados_pos_limite: 150, processados_20min: 0, maduros_20min: 30 });
    // /api/health só faz PING (src/lib/health-check.ts:91): continua "ok" mesmo com o Redis recusando escrita.
    const r = await executar(opcoes(b, { fetcher: fetcherFalso({ saude: { status: 200, corpo: '{"status":"ok"}' } }) }));
    expect(servico(r, "api", "GET /api/health").estado).toBe("ok");
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.join(" ")).toContain(ALARME_FRASE);
    expect(r.alarmes_destacados.join(" ")).toContain("a ferramenta não distingue");
  });

  it("fila parada de verdade (worker morto, mesmos números das sondas): também observar com o alarme em destaque, com a API saudável ou ruim", async () => {
    for (const saude of [undefined, { status: 503, corpo: '{"status":"degraded"}' }, { status: 503, corpo: "" }, { status: 503, corpo: '{"status":"draining"}' }]) {
      const b = new BancoFalso(40);
      b.respostas["W:meta"] = PARADO;
      const r = await executar(opcoes(b, { fetcher: fetcherFalso({ saude }) }));
      expect(r.veredito, JSON.stringify(saude)).toBe("observar");
      expect(r.alarmes_destacados.join(" "), JSON.stringify(saude)).toContain(ALARME_FRASE);
    }
  });

  it("a consulta continua usando o limite da publicação (10:00 menos 10 min; o banco marca 10:40: 3000 s) e o alarme sai com órfãos sem organização ao lado", async () => {
    for (const semOrg of [0, 240]) {
      const b = new BancoFalso(40);
      b.respostas["W:meta"] = linha({ atrasados: 150, atrasados_pos_limite: 150, processados_20min: 0, maduros_20min: 30, sem_org_atrasados: semOrg });
      const r = await executar(opcoes(b));
      expect(b.consultasFeitas.find((s) => s.includes("atrasados_pos_limite"))).toContain("3000 seconds");
      expect(r.veredito, `sem org ${semOrg}`).toBe("observar");
      expect(r.alarmes_destacados.join(" "), `sem org ${semOrg}`).toContain(ALARME_FRASE);
      if (semOrg) expect(r.alarmes_destacados.join(" "), `sem org ${semOrg}`).toContain("SEM organização acumulados");
    }
  });

  it("99 não processados, ou 100 sem recebidos maduros, ou com o worker processando: não é o alarme de fila parada (os outros alarmes continuam)", async () => {
    for (const l of [linha({ atrasados: 99, atrasados_pos_limite: 99, maduros_20min: 30 }), linha({ atrasados: 100, atrasados_pos_limite: 100, maduros_20min: 0 }), linha({ atrasados: 150, atrasados_pos_limite: 150, processados_20min: 40, maduros_20min: 30 })]) {
      const b = new BancoFalso(40);
      b.respostas["W:meta"] = l;
      const r = await executar(opcoes(b));
      expect(r.veredito).toBe("observar");
      expect(r.alarmes_destacados.join(" ")).not.toContain(ALARME_FRASE);
    }
  });

  it("o texto antigo que prometia 'voltar' com a fila parada e a API saudável saiu de todos os alarmes", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = linha({ atrasados: 150, atrasados_pos_limite: 0, processados_20min: 500, maduros_20min: 30 });
    const r = await executar(opcoes(b));
    expect(r.alarmes_destacados.join(" ")).toContain("eventos da Meta sem processar");
    expect(r.alarmes_destacados.join(" ")).not.toMatch(/dar voltar|só dá voltar/);
  });
});

describe("quinta conferência: a saída diz com todas as letras que não há caminho automático de voltar", () => {
  it("modo padrão: o JSON e o topo do relatório trazem o aviso e a evolução prevista (frente #423); não há confirmação em duas leituras", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = vivo({ atrasados: 150, atrasados_pos_limite: 150, processados_20min: 0, maduros_20min: 30 });
    const r = await executar(opcoes(b));
    expect(r.politica.voltar_automatico).toBe(false);
    expect(r.politica.aviso_voltar).toContain('NENHUM CAMINHO AUTOMÁTICO DE "VOLTAR"');
    expect(r.politica.aviso_voltar).toContain("SEGUIR ou OBSERVAR");
    expect(r.politica.aviso_voltar).toContain("prova medida de versão e de sinal de vida por serviço (frente #423)");
    expect(r.politica.aviso_voltar).toContain("NÃO implementada");
    expect(Object.keys(r)).not.toContain("confirmacao");
    const md = paraMarkdown(r);
    const topo = md.slice(md.indexOf("## Veredito"), md.indexOf("## Política de rollback"));
    expect(topo).toContain('NENHUM CAMINHO AUTOMÁTICO DE "VOLTAR"');
    // O aviso vem antes dos alarmes em destaque e dos motivos.
    expect(topo.indexOf("NENHUM CAMINHO AUTOMÁTICO")).toBeLessThan(topo.indexOf("ALARME: fila da Meta"));
    expect(md).toContain("a ferramenta não tem nenhum caminho automático de VOLTAR");
    expect(md).not.toContain("confirmação em duas leituras");
    expect(md).not.toContain("CONFIRMADA");
  });

  it("linha de base e demais modos também dizem; só o modo antigo explícito muda o aviso e o marca como NÃO autorizado", async () => {
    for (const modo of ["linha-de-base", "pos-30min", "pos-24h", "pos-rollback"] as const) {
      const r = await executar(opcoes(new BancoFalso(40), { modo, publicadoEm: modo === "linha-de-base" ? null : PUBLICADO }));
      expect(r.politica.aviso_voltar, modo).toContain('NENHUM CAMINHO AUTOMÁTICO DE "VOLTAR"');
      expect(r.veredito, modo).not.toBe("voltar");
    }
    const b = new BancoFalso(40);
    b.respostas.M1 = [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 2 }];
    const antigo = await executar(opcoes(b, { modoMetricas: "rollback-por-metrica" }));
    expect(antigo.veredito).toBe("voltar");
    expect(antigo.politica).toMatchObject({ voltar_automatico: true });
    expect(antigo.politica.aviso_voltar).toContain("NÃO AUTORIZADO durante os 14 dias de observação");
    expect(antigo.motivos[0]).toContain("NÃO autorizado durante os 14 dias de observação");
    expect(paraMarkdown(antigo)).toContain("NÃO AUTORIZADO durante os 14 dias de observação");
  });
});

// ---------------------------------------------------------------------------
// Quinta conferência, item 4: o fuso UTC é fixado e CONFERIDO na própria transação de leitura. As consultas comparam colunas de data sem
// fuso (gravadas em UTC pelo Prisma) com now(); numa sessão em outro fuso as janelas deslocam. Sem fixar ou conferir: não verificável.
// ---------------------------------------------------------------------------
describe("quinta conferência: fuso UTC fixado e conferido na transação de leitura", () => {
  const ORDEM = (script: string, ...trechos: string[]) => trechos.map((t) => script.indexOf(t));

  it("o script de uma consulta de dados fixa UTC, confere (SHOW timezone) e só então roda a consulta; a identidade não depende disso", () => {
    const script = montarScript("SELECT 1 AS x", true);
    const [begin, local, set, mostra, guarda, consulta] = ORDEM(script, "BEGIN READ ONLY", "SET LOCAL statement_timeout", "SET LOCAL TIME ZONE 'UTC'", "'FUSO:' || current_setting('TimeZone')", "RAISE EXCEPTION 'fuso_nao_utc", "'RESULT:'");
    for (const i of [begin, local, set, mostra, guarda, consulta]) expect(i).toBeGreaterThanOrEqual(0);
    expect([begin, local, set, mostra, guarda, consulta]).toEqual([...[begin, local, set, mostra, guarda, consulta]].sort((a, b) => a - b));
    expect(script).toContain("'UTC', 'Etc/UTC'");
    // Fixado só dentro da transação (SET LOCAL), nunca na sessão.
    expect(script).not.toMatch(/SET (SESSION )?TIME ZONE|SET timezone/i);
    const semFuso = montarScript("SELECT 1 AS x", false);
    expect(semFuso).not.toContain("TIME ZONE");
    expect(semFuso).not.toContain("FUSO:");
  });

  it("a conferência exige a linha FUSO: em UTC; outro fuso, linha ausente ou a trava do script falhando é erro do tipo fuso, nunca resultado", () => {
    const resultado = 'RESULT:[{"x":1}]';
    expect(interpretarSaida(0, `FUSO:UTC\n${resultado}\n`, "", true)).toEqual([{ x: 1 }]);
    expect(interpretarSaida(0, `FUSO:Etc/UTC\n${resultado}\n`, "", true)).toEqual([{ x: 1 }]);
    for (const [saida, rotulo] of [[`FUSO:America/Sao_Paulo\n${resultado}\n`, "outro fuso"], [`${resultado}\n`, "sem a linha de conferência"], [`FUSO:\n${resultado}\n`, "linha vazia"]] as const) {
      expect(() => interpretarSaida(0, saida, "", true), rotulo).toThrowError(ErroBanco);
      try {
        interpretarSaida(0, saida, "", true);
      } catch (e) {
        expect((e as ErroBanco).tipo, rotulo).toBe("fuso");
      }
    }
    // Sem a conferência pedida (identidade), a linha não é exigida.
    expect(interpretarSaida(0, `${resultado}\n`, "", false)).toEqual([{ x: 1 }]);
    // psql falhando: a trava (nas duas línguas do servidor), um SET de fuso recusado e erros comuns.
    expect(classificarErro("ERROR:  fuso_nao_utc: America/Sao_Paulo")).toBe("fuso");
    expect(classificarErro('ERRO:  valor inválido para o parâmetro "TimeZone": "UTC"')).toBe("fuso");
    expect(classificarErro('ERROR:  invalid value for parameter "TimeZone": "x"')).toBe("fuso");
    expect(classificarErro("ERROR:  permission denied for table messages")).toBe("permissao");
    // Erro de SQL que só cita "time zone" (tipo da coluna) continua sendo erro da consulta, não fuso.
    expect(classificarErro("ERROR:  operator does not exist: timestamp with time zone > text")).toBe("outro");
    expect(() => interpretarSaida(3, "", "ERROR:  fuso_nao_utc: America/Sao_Paulo", true)).toThrowError(/fuso_nao_utc/);
  });

  describe("PsqlBanco com um psql de mentira (sem rede e sem banco)", () => {
    function psqlFalso(saida: string, codigo = 0, stderr = "") {
      const dir = mkdtempSync(join(tmpdir(), "psql-falso-"));
      const entrada = join(dir, "entrada.sql");
      writeFileSync(join(dir, "psql"), `#!/bin/sh\ncat > "${entrada}"\nprintf '%s' "$FALSO_SAIDA"\nprintf '%s' "$FALSO_ERRO" >&2\nexit ${codigo}\n`);
      chmodSync(join(dir, "psql"), 0o755);
      return { dir, entrada, env: { FALSO_SAIDA: saida, FALSO_ERRO: stderr } };
    }
    async function comPsql<T>(f: ReturnType<typeof psqlFalso>, rodar: () => Promise<T>): Promise<T> {
      const antes = { PATH: process.env.PATH, S: process.env.FALSO_SAIDA, E: process.env.FALSO_ERRO };
      process.env.PATH = `${f.dir}:${antes.PATH}`;
      process.env.FALSO_SAIDA = f.env.FALSO_SAIDA;
      process.env.FALSO_ERRO = f.env.FALSO_ERRO;
      try {
        return await rodar();
      } finally {
        process.env.PATH = antes.PATH;
        if (antes.S === undefined) delete process.env.FALSO_SAIDA;
        else process.env.FALSO_SAIDA = antes.S;
        if (antes.E === undefined) delete process.env.FALSO_ERRO;
        else process.env.FALSO_ERRO = antes.E;
      }
    }

    it("consultar envia o script com UTC fixado e conferido e devolve as linhas quando o psql confirma UTC", async () => {
      const f = psqlFalso('FUSO:UTC\nRESULT:[{"n":4}]\n');
      const rows = await comPsql(f, () => new PsqlBanco().consultar("SELECT 4 AS n"));
      expect(rows).toEqual([{ n: 4 }]);
      const enviado = readFileSync(f.entrada, "utf8");
      expect(enviado).toContain("SET LOCAL TIME ZONE 'UTC'");
      expect(enviado.indexOf("SET LOCAL TIME ZONE 'UTC'")).toBeLessThan(enviado.indexOf("SELECT 4 AS n"));
    });

    it("psql que devolve outro fuso (sessão fora de UTC que a trava não corrigiu) ou nenhuma conferência: a leitura falha com tipo fuso", async () => {
      for (const saida of ['FUSO:America/Sao_Paulo\nRESULT:[{"n":4}]\n', 'RESULT:[{"n":4}]\n']) {
        const f = psqlFalso(saida);
        await expect(comPsql(f, () => new PsqlBanco().consultar("SELECT 4 AS n"))).rejects.toMatchObject({ name: "ErroBanco", tipo: "fuso" });
      }
      const recusado = psqlFalso("", 3, "ERROR:  fuso_nao_utc: America/Sao_Paulo");
      await expect(comPsql(recusado, () => new PsqlBanco().consultar("SELECT 4 AS n"))).rejects.toMatchObject({ tipo: "fuso" });
    });

    it("a identidade (recusa de conexão que não é de leitura) roda sem a trava de fuso e continua funcionando", async () => {
      const f = psqlFalso('RESULT:[{"usuario":"crm_leitura","somente_leitura":"on","superusuario":false,"escrita":0}]\n');
      const id = await comPsql(f, () => new PsqlBanco().identidade());
      expect(id).toMatchObject({ usuario: "crm_leitura", somenteLeitura: "on", permissoesDeEscrita: 0 });
      expect(readFileSync(f.entrada, "utf8")).not.toContain("TIME ZONE");
    });
  });

  it("sem o fuso conferido, as leituras que dependem de data viram não verificável (M1 a M6, workers), com alarme em destaque: observar, nunca seguir nem ok", async () => {
    const b = new BancoFalso(40);
    const consultar = b.consultar.bind(b);
    b.consultar = async (sql: string) => {
      if (/^-- id: M\d+/m.test(sql) || sql.includes("now()")) throw new ErroBanco("fuso da sessão é \"America/Sao_Paulo\", não UTC", "fuso");
      return consultar(sql);
    };
    for (const provedor of [declaracoes, soVersao, null]) {
      // Sem o relógio do banco (a mesma trava), o "agora" vem da máquina: aqui fixo no mesmo instante do banco falso.
      const r = await executar(opcoes(b, { provedorVersao: provedor, agora: () => new Date(AGORA_DB(40)) }));
      expect(r.veredito).toBe("observar");
      for (const v of r.verificacoes.filter((x) => x.estado !== "nao_aplicavel")) {
        expect(v.estado, v.id).toBe("nao_verificavel");
        expect(v.resumo, v.id).toContain("fuso UTC da sessão não fixado ou não conferido");
      }
      for (const nome of ["worker-meta-webhook", "worker-whatsapp", "worker-automations", "worker-campaigns", "worker-distribution", "worker-etl"]) {
        const w = r.servicos.find((s) => s.servico === nome && !s.verificacao.startsWith("versão"))!;
        expect(w.estado, nome).toBe("nao_verificavel");
        expect(w.falhaDeLeitura, nome).toBe(true);
      }
      expect(r.alarmes_destacados.join(" ")).toContain("fuso UTC da sessão do banco não fixado ou não conferido");
      expect(r.gatilhos_rollback.every((g) => g.situacao !== false)).toBe(true);
    }
  });

  it("uma leitura em outro fuso nunca é 'erro' mudo nem 'ok': o motivo do veredito cita o fuso", async () => {
    const b = new BancoFalso(40);
    b.respostas.M3 = new ErroBanco("fuso da sessão é \"America/Sao_Paulo\", não UTC", "fuso");
    b.respostas["W:automacoes"] = new ErroBanco("fuso da sessão é \"America/Sao_Paulo\", não UTC", "fuso");
    const r = await executar(opcoes(b));
    expect(r.verificacoes.find((v) => v.id === "M3")!.estado).toBe("nao_verificavel");
    expect(r.servicos.find((s) => s.servico === "worker-automations" && !s.verificacao.startsWith("versão"))).toMatchObject({ estado: "nao_verificavel", falhaDeLeitura: true });
    expect(r.motivos.join(" ")).toContain("fuso UTC");
    expect(r.veredito).toBe("observar");
  });
});

// ---------------------------------------------------------------------------
// Quinta conferência, item 6: o arquivo de declarações também pode estar errado como um todo. Serviço obrigatório ausente (com arquivo),
// chave desconhecida e valor de saúde desconhecido saem como alarme em destaque. Sem arquivo nenhum continua pendência rotineira.
// ---------------------------------------------------------------------------
describe("quinta conferência: alarmes em destaque do arquivo de declarações", () => {
  const entrada = (extra: Record<string, unknown> = {}) => ({ sha: SHA, fonte: "log", saude: "ok", bootEm: "2026-12-15T10:05:00Z", ...extra });
  const completo = () => Object.fromEntries(TODOS.map((s) => [s, entrada()]));
  const rodar = (arquivo: Record<string, unknown> | null) => executar(opcoes(new BancoFalso(40), { provedorVersao: arquivo ? provedorDeArquivo(JSON.stringify(arquivo)) : null }));
  const alarmes = (r: Awaited<ReturnType<typeof executar>>) => r.alarmes_destacados.join(" || ");

  it("controle: o arquivo completo e correto segue, sem nenhum desses alarmes", async () => {
    const r = await rodar(completo());
    expect(efetivo(r)).toBe("seguir");
    expect(r.alarmes_destacados).toEqual([]);
    expect(r.servicos.some((s) => s.servico === "arquivo-de-declaracoes")).toBe(false);
  });

  it("sem arquivo nenhum (ou arquivo vazio): pendência rotineira, sem alarme em destaque de ausência", async () => {
    for (const arquivo of [null, {}]) {
      const r = await rodar(arquivo);
      expect(r.veredito).toBe("observar");
      expect(alarmes(r)).not.toContain("AUSENTE");
      expect(r.pendencias_manuais.join(" ")).toContain("Sem prova de versão de 11 serviço(s)");
    }
  });

  it("arquivo que declara só alguns serviços (o exemplo do runbook: os dois de reinício manual): os outros 9 saem como AUSENTES, num alarme só", async () => {
    const r = await rodar({ "worker-campaigns": entrada(), "worker-distribution": entrada() });
    expect(r.veredito).toBe("observar");
    const a = r.alarmes_destacados.filter((x) => x.includes("AUSENTE(S)"));
    expect(a).toHaveLength(1);
    for (const s of TODOS.filter((x) => !["worker-campaigns", "worker-distribution"].includes(x))) expect(a[0], s).toContain(s);
    expect(a[0]).not.toContain("worker-campaigns,");
    expect(a[0]).toContain("que declara outros serviços");
    expect(paraMarkdown(r)).toContain("**ALARME: serviço(s) obrigatório(s) AUSENTE(S) do arquivo de declarações");
  });

  it("um serviço removido do arquivo completo, um de cada vez: alarme em destaque nomeando só ele; nunca seguir, nunca voltar", async () => {
    for (const falta of TODOS) {
      const arquivo = completo();
      delete (arquivo as Record<string, unknown>)[falta];
      const r = await rodar(arquivo);
      expect(r.veredito, falta).toBe("observar");
      const a = r.alarmes_destacados.find((x) => x.includes("AUSENTE(S)"))!;
      expect(a, falta).toContain(`declarações, que declara outros serviços: ${falta};`);
      expect(r.servicos.find((s) => s.servico === falta && s.verificacao.startsWith("versão"))!.alarmeDestacado, falta).toBe(a);
    }
  });

  it("provedor sem inspeção (função simples): a ausência também é achada pelo que ele devolve", async () => {
    const simples = async (s: string) => (["api", "worker-etl"].includes(s) ? { sha: SHA, fonte: "teste" } : null);
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: simples }));
    expect(alarmes(r)).toContain("AUSENTE(S)");
    expect(alarmes(r)).toContain("crm-mcp");
    expect(r.veredito).toBe("observar");
  });

  it("chave de serviço desconhecida (nome digitado errado): alarme em destaque, item próprio em ALARME, e o serviço certo fica ausente", async () => {
    const arquivo = completo() as Record<string, unknown>;
    arquivo["worker-campaings"] = arquivo["worker-campaigns"];
    delete arquivo["worker-campaigns"];
    const r = await rodar(arquivo);
    expect(r.veredito).toBe("observar");
    expect(alarmes(r)).toContain('chave de serviço DESCONHECIDA no arquivo de declarações (1): "worker-campaings"');
    expect(alarmes(r)).toContain("AUSENTE(S)");
    expect(alarmes(r)).toContain("worker-campaigns;");
    expect(r.servicos.find((s) => s.servico === "arquivo-de-declaracoes")).toMatchObject({ estado: "alarme" });
    expect(r.motivos.join(" ")).toContain("ALARME: chave de serviço DESCONHECIDA");
  });

  it("chave 'frontend' é conhecida (a ferramenta a lê para ciclo de quedas); qualquer outra, como 'redis' ou 'api2', é desconhecida", async () => {
    const com = (chave: string) => ({ ...completo(), [chave]: entrada() });
    expect(alarmes(await rodar(com("frontend")))).not.toContain("DESCONHECIDA");
    const r = await rodar({ ...com("redis"), api2: entrada() });
    expect(alarmes(r)).toContain("(2): \"redis\", \"api2\"");
    expect(r.veredito).toBe("observar");
  });

  it("valor de saúde desconhecido ('OK', 'ciclo-de-quedas', número, nulo, vazio): alarme em destaque nomeando o serviço; ignorado (não vira ok nem ciclo)", async () => {
    for (const valor of ["OK", "ciclo-de-quedas", "ciclo de quedas", "caido", 1, null, ""]) {
      const r = await rodar({ ...completo(), "worker-etl": entrada({ saude: valor }) });
      const rotulo = JSON.stringify(valor);
      expect(r.veredito, rotulo).toBe("observar");
      expect(alarmes(r), rotulo).toContain('valor de saúde DESCONHECIDO no arquivo de declarações (1): "worker-etl": ');
      expect(alarmes(r), rotulo).toContain('só "ok" e "ciclo_de_quedas" são reconhecidos');
      expect(r.servicos.find((s) => s.servico === "arquivo-de-declaracoes"), rotulo).toMatchObject({ estado: "alarme" });
      // Ignorado: o ciclo de quedas digitado errado NÃO vira o alarme de ciclo, e uma saúde 'ok' errada não libera serviço sem medição.
      expect(alarmes(r), rotulo).not.toContain("ciclo de quedas DECLARADO");
    }
    // Serviço sem medição possível com saúde inválida continua sem prova de saúde (não vira ok).
    const sem = await rodar({ ...completo(), "api-public": entrada({ saude: "OK" }) });
    expect(sem.servicos.find((s) => s.servico === "api-public")!.estado).toBe("nao_verificavel");
  });

  it("valor muito longo na chave ou na saúde é cortado no relatório", async () => {
    const longo = "x".repeat(500);
    const r = await rodar({ ...completo(), [longo]: entrada({ saude: longo }) });
    const a = alarmes(r);
    expect(a).toContain("DESCONHECIDA");
    expect(a).not.toContain(longo);
    expect(a.length).toBeLessThan(2000);
  });

  it("varredura: nenhum defeito do arquivo dá voltar nem seguir, com a API, as métricas e o frontend saudáveis", async () => {
    const defeitos: Array<Record<string, unknown>> = [
      {},
      { "worker-etl": entrada({ saude: "OK" }) },
      { redis: entrada() },
      { api: entrada({ saude: "ciclo-de-quedas" }), "api-public": entrada({ saude: 3 }) },
      { frontend: entrada({ saude: "ciclo_de_quedas" }) },
    ];
    for (const [i, extra] of defeitos.entries()) {
      for (const falta of [null, "worker-campaigns", "api", "crm-mcp"]) {
        const arquivo = { ...completo(), ...extra } as Record<string, unknown>;
        if (falta) delete arquivo[falta];
        const r = await rodar(arquivo);
        const rotulo = JSON.stringify([i, falta]);
        expect(r.veredito, rotulo).not.toBe("voltar");
        if (i > 0 || falta) expect(efetivo(r), rotulo).not.toBe("seguir");
        else expect(efetivo(r), rotulo).toBe("seguir");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Quinta conferência, item 7: textos que a conferência refutou.
// ---------------------------------------------------------------------------
describe("quinta conferência: textos corrigidos", () => {
  const ciclo = (nomes: string[]) => provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: nomes.includes(s) ? "ciclo_de_quedas" : "ok", bootEm: "2026-12-15T10:05:00Z" }]))));

  it("ciclo declarado junto com medição boa: o motivo não se contradiz (alarme só por declaração, medição no instante) e não repete o texto do alarme", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: ciclo(["api", "worker-etl"]) }));
    expect(r.veredito).toBe("observar");
    for (const nome of ["api", "worker-etl"]) {
      const item = r.servicos.find((s) => s.servico === nome && !s.verificacao.startsWith("versão"))!;
      const alarme = item.alarmeDestacado!;
      expect(alarme, nome).toContain(`ciclo de quedas DECLARADO por pessoa em "${nome}"`);
      // O alarme aparece uma única vez no conjunto de motivos (antes aparecia duas: no ALARME e de novo no detalhe do item).
      expect(r.motivos.join("\n").split(alarme).length - 1, nome).toBe(1);
      expect(item.detalhe, nome).toContain(`${ANOTACAO_DECLARADO}: ciclo de quedas DECLARADO`);
      expect(item.detalhe, nome).toContain("sem mudar o estado do serviço");
      expect(item.estado, nome).toBe("ok");
      expect(item.detalhe, nome).toContain("medição automática no instante da leitura");
      expect(item.detalhe, nome).toContain("um retrato não prova que não houve reinícios");
      expect(item.detalhe, nome).not.toContain("a decisão é de uma pessoa");
      // O serviço não está "em alarme" (estado é o da medição): o alarme aparece só uma vez, como ALARME em destaque.
      expect(r.motivos.some((m) => m.startsWith(`${nome} em alarme`)), nome).toBe(false);
      expect(r.motivos.some((m) => m.startsWith(`ALARME: ${alarme}`)), nome).toBe(true);
    }
  });

  it("ciclo declarado em serviço sem medição boa: o detalhe também não repete o alarme nem afirma que a medição está ok", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:automacoes"] = [{ recente: 0, n_1h: 0, n_24h: 100, ultimo: "2026-12-15T05:00:00" }];
    const r = await executar(opcoes(b, { provedorVersao: ciclo(["worker-automations"]) }));
    const item = r.servicos.find((s) => s.servico === "worker-automations" && !s.verificacao.startsWith("versão"))!;
    expect(item.detalhe).toContain("sem atividade");
    expect(item.detalhe).not.toContain("um retrato não prova");
    expect(r.motivos.join("\n").split(item.alarmeDestacado!.split(" | ")[0]).length - 1).toBe(1);
  });

  it("nenhum alarme, motivo ou relatório afirma que Redis ou banco fora 'derruba' ou 'deixa ruim' a API na mesma leitura (refutado: manutenção já terminada e PING ok com escrita recusada)", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = PARADO;
    for (const saude of [undefined, { status: 503, corpo: '{"status":"degraded"}' }, { status: 503, corpo: JSON.stringify({ status: "degraded", db: { ok: false }, redis: { ok: true } }) }]) {
      const r = await executar(opcoes(b, { fetcher: fetcherFalso({ saude }) }));
      const tudo = `${r.alarmes_destacados.join(" ")} ${r.motivos.join(" ")} ${paraMarkdown(r)} ${r.servicos.map((s) => s.detalhe).join(" ")}`;
      expect(tudo).not.toMatch(/derruba|deixa a API|API ruim|API não está saudável na mesma leitura/);
    }
  });
});

// ---------------------------------------------------------------------------
// Sexta conferência (head 218f3a21): N1 (relógio do banco), N2 (observar por problema sempre com alarme em destaque) e o nit da saída de erro
// ---------------------------------------------------------------------------
type FalhaRelogio = "ok" | "erro" | "vazio" | "invalido" | "sem_fuso" | "fuso";

/** Faz a n-ésima leitura de `SELECT now()` falhar (a 1ª é a do início da execução; a 2ª, a da leitura dos serviços). */
function relogioComFalhas(b: BancoFalso, falhas: FalhaRelogio[]): BancoFalso {
  const consultar = b.consultar.bind(b);
  let n = 0;
  b.consultar = async (sql: string) => {
    if (!/^-- id: M\d+/m.test(sql) && /SELECT now\(\)/.test(sql)) {
      b.consultasFeitas.push(sql);
      const f = falhas[n++] ?? "ok";
      if (f === "erro") throw new ErroBanco("connection reset by peer", "outro");
      if (f === "fuso") throw new ErroBanco('fuso da sessão é "America/Sao_Paulo", não UTC', "fuso");
      if (f === "vazio") return [];
      if (f === "invalido") return [{ agora: "ontem" }];
      if (f === "sem_fuso") return [{ agora: AGORA_DB(b.minDepois).replace("Z", "") }];
      return [{ agora: AGORA_DB(b.minDepois) }];
    }
    return consultar(sql);
  };
  return b;
}

const ALARME_RELOGIO = "relógio do banco indisponível: conferir a conexão de leitura";
const relogio = (r: Awaited<ReturnType<typeof executar>>) => r.servicos.filter((s) => s.servico === "relógio do banco");
/** A máquina "está" 40 min depois da publicação (o relógio da máquina só entra como aproximação). */
const MAQUINA_40 = () => new Date(AGORA_DB(40));

describe("sexta conferência N1: relógio do banco indisponível nunca dá seguir nem cai em silêncio para o relógio da máquina", () => {
  const combinacoes: Array<[string, FalhaRelogio[]]> = [
    ["as duas leituras falham", ["erro", "erro"]],
    ["só a primeira falha", ["erro", "ok"]],
    ["só a segunda falha", ["ok", "erro"]],
    ["a hora volta vazia", ["vazio", "vazio"]],
    ["a hora volta ilegível", ["invalido", "invalido"]],
    ["a hora volta SEM fuso (leria no fuso da máquina)", ["sem_fuso", "sem_fuso"]],
  ];

  it("controle: com as duas leituras do relógio boas, segue, sem alarme e sem aproximação", async () => {
    const r = await executar(opcoes(relogioComFalhas(new BancoFalso(40), []), { agora: MAQUINA_40 }));
    expect(efetivo(r)).toBe("seguir");
    expect(r.alarmes_destacados).toEqual([]);
    expect(r.decorrido_aproximado).toBe(false);
    expect(relogio(r)).toEqual([]);
  });

  it("qualquer falha na leitura do relógio, em cada uma das chamadas e em todos os modos: observar, alarme em destaque, item não verificável, nunca seguir", async () => {
    for (const modo of ["linha-de-base", "pos-30min", "pos-24h", "pos-rollback"] as const) {
      for (const [nome, falhas] of combinacoes) {
        const r = await executar(opcoes(relogioComFalhas(new BancoFalso(40), falhas), { modo, publicadoEm: modo === "linha-de-base" ? null : PUBLICADO, agora: MAQUINA_40 }));
        const rotulo = `${modo}: ${nome}`;
        expect(r.veredito, rotulo).toBe("observar");
        expect(r.alarmes_destacados, rotulo).toContain(ALARME_RELOGIO);
        expect(r.motivos.join(" "), rotulo).toContain(`ALARME: ${ALARME_RELOGIO}`);
        expect(paraMarkdown(r), rotulo).toContain(`**ALARME: ${ALARME_RELOGIO}**`);
        const itens = relogio(r);
        expect(itens.length, rotulo).toBe(falhas.filter((f) => f !== "ok").length);
        for (const i of itens) expect(i, rotulo).toMatchObject({ estado: "nao_verificavel", falhaDeLeitura: true, alarmeDestacado: ALARME_RELOGIO });
      }
    }
  });

  it("falha na primeira leitura: sem hora do banco no relatório e o tempo decorrido sai como APROXIMAÇÃO pelo relógio da máquina (nunca em silêncio)", async () => {
    for (const falhas of [["erro", "ok"], ["erro", "erro"]] as FalhaRelogio[][]) {
      const r = await executar(opcoes(relogioComFalhas(new BancoFalso(40), falhas), { agora: MAQUINA_40 }));
      expect(r.momento_db).toBeNull();
      expect(r.decorrido_aproximado).toBe(true);
      expect(r.decorrido_min).toBe(40);
      expect(paraMarkdown(r)).toContain("aproximação pelo relógio da máquina");
      expect(r.motivos.join(" ")).toContain("APROXIMADO pelo relógio da máquina");
    }
    const so2 = await executar(opcoes(relogioComFalhas(new BancoFalso(40), ["ok", "erro"]), { agora: MAQUINA_40 }));
    expect(so2.momento_db).not.toBeNull();
    expect(so2.decorrido_aproximado).toBe(false);
  });

  it("falha só na segunda leitura: o boot declarado não prova nada (sem relógio do banco não há como conferir a data) e vira alarme nomeando o serviço", async () => {
    const comBoot = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: "ok", bootEm: "2026-12-15T10:05:00Z" }]))));
    const ok = await executar(opcoes(relogioComFalhas(new BancoFalso(40), []), { agora: MAQUINA_40, provedorVersao: comBoot }));
    expect(efetivo(ok)).toBe("seguir");
    const r = await executar(opcoes(relogioComFalhas(new BancoFalso(40), ["ok", "erro"]), { agora: MAQUINA_40, provedorVersao: comBoot }));
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.join(" ")).toContain("relógio do banco indisponível: não dá para conferir se a data está no futuro");
    expect(r.alarmes_destacados.join(" ")).toContain('"worker-campaigns"');
  });

  it("falha por fuso não conferido: o alarme do relógio continua e o do fuso é somado (nunca seguir)", async () => {
    const r = await executar(opcoes(relogioComFalhas(new BancoFalso(40), ["fuso", "fuso"]), { agora: MAQUINA_40 }));
    expect(r.veredito).toBe("observar");
    expect(r.alarmes_destacados.some((a) => a.includes(ALARME_RELOGIO) && a.includes("fuso UTC da sessão do banco não fixado ou não conferido"))).toBe(true);
  });

  it("relógio da máquina atrasado em relação à publicação, com o relógio do banco fora: recusa com mensagem clara em vez de relatório com tempo inventado", async () => {
    await expect(executar(opcoes(relogioComFalhas(new BancoFalso(40), ["erro", "erro"]), { agora: () => new Date(PUBLICADO.getTime() - 60_000) }))).rejects.toThrow(/relógio do banco indisponível/);
  });
});

type Rel = Awaited<ReturnType<typeof executar>>;
/** O alarme em destaque nomeia o serviço (ou a verificação): palavra inteira, sem diferença de caixa ("API" nomeia "api"). */
const nomeia = (r: Rel, nome: string) => new RegExp(`(^|[^\\w-])${nome.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}($|[^\\w-])`, "i").test(r.alarmes_destacados.join(" || "));
const WORKERS_COM_SINAL: Array<[string, string]> = [["W:meta", "worker-meta-webhook"], ["W:whatsapp", "worker-whatsapp"], ["W:automacoes", "worker-automations"], ["W:campanhas", "worker-campaigns"], ["W:distribuicao", "worker-distribution"], ["W:etl", "worker-etl"]];

describe("sexta conferência N2: observar por problema sempre traz alarme em destaque que nomeia o serviço e diz o que conferir", () => {
  it("worker direto sem atividade: alarme em destaque nomeia o worker, diz as causas possíveis sem culpar a publicação e o que conferir", async () => {
    for (const [chave, worker] of WORKERS_COM_SINAL.filter(([, w]) => ["worker-meta-webhook", "worker-whatsapp", "worker-automations"].includes(w))) {
      const b = new BancoFalso(40);
      b.respostas[chave] = SEM_ATIVIDADE;
      const r = await executar(opcoes(b));
      expect(r.veredito, worker).toBe("observar");
      expect(nomeia(r, worker), worker).toBe(true);
      const a = r.alarmes_destacados.find((x) => x.includes(worker))!;
      for (const causa of ["pouco tráfego", "provedor de IA fora", "interruptor geral", "worker parado"]) expect(a, `${worker}: ${causa}`).toContain(causa);
      expect(a, worker).toContain("não prova falha da publicação");
      expect(a, worker).toMatch(/conferir/i);
      expect(r.motivos.join(" "), worker).toContain("ALARME:");
    }
  });

  it("consulta de worker que falha por erro comum ou por permissão (com sinal definido): alarme em destaque nomeia o worker e diz o que conferir", async () => {
    for (const [chave, worker] of WORKERS_COM_SINAL) {
      for (const erro of [new ErroBanco("canceling statement due to statement timeout", "outro"), new ErroBanco("permission denied for table messages", "permissao")]) {
        const b = new BancoFalso(40);
        b.respostas[chave] = erro;
        const r = await executar(opcoes(b));
        const rotulo = `${worker}: ${erro.tipo}`;
        expect(r.veredito, rotulo).toBe("observar");
        expect(nomeia(r, worker), rotulo).toBe(true);
        expect(r.alarmes_destacados.find((x) => x.includes(worker)), rotulo).toMatch(/conferir/i);
      }
    }
  });

  it("leitura do frontend que falhou (HTTP, rede) ou deu revisão diferente: alarme em destaque nomeia o frontend e diz o que conferir", async () => {
    for (const revisao of [{ status: 503, corpo: "" }, { status: 200, corpo: "<html>" }, new Error("ECONNRESET"), { status: 200, corpo: '{"revision":"d5c70e586e24"}' }]) {
      const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ revisao }) }));
      const rotulo = revisao instanceof Error ? revisao.message : `${revisao.status} ${revisao.corpo}`;
      expect(r.veredito, rotulo).toBe("observar");
      expect(nomeia(r, "frontend"), rotulo).toBe(true);
      expect(r.alarmes_destacados.find((x) => x.includes("frontend")), rotulo).toMatch(/conferir/i);
    }
  });

  it("verificação (M1 a M11) que falhou, não pôde ser lida ou está em alarme: alarme em destaque nomeia a verificação e diz o que conferir", async () => {
    for (const [resp, id] of [
      [new ErroBanco("canceling statement due to statement timeout", "outro"), "M1"],
      [new ErroBanco("permission denied", "permissao"), "M3"],
      [[{ org: "Cruzeiro EaD", direction: "in", agora: 100, semana_passada: 500 }], "M4"],
    ] as Array<[Resposta, string]>) {
      const b = new BancoFalso(70);
      b.respostas[id] = resp;
      const r = await executar(opcoes(b));
      expect(r.veredito, id).toBe("observar");
      expect(nomeia(r, id), id).toBe(true);
      expect(r.alarmes_destacados.find((x) => new RegExp(`\\b${id}\\b`).test(x)), id).toMatch(/conferir/i);
    }
  });

  it("alarmes que já existiam passam a nomear o serviço: fuso por worker, eventos da Meta sem organização, arquivo de declarações", async () => {
    const fuso = new BancoFalso(40);
    fuso.respostas["W:etl"] = new ErroBanco("fuso da sessão é \"America/Sao_Paulo\", não UTC", "fuso");
    const rf = await executar(opcoes(fuso));
    expect(nomeia(rf, "worker-etl")).toBe(true);
    expect(rf.alarmes_destacados.join(" ")).toContain("fuso UTC da sessão do banco não fixado ou não conferido");

    const semOrg = new BancoFalso(40);
    semOrg.respostas["W:meta"] = vivo({ atrasados: 0, sem_org_atrasados: 60 });
    const rs = await executar(opcoes(semOrg));
    expect(rs.veredito).toBe("observar");
    expect(nomeia(rs, "worker-meta-webhook")).toBe(true);

    const comArquivo = provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: "ok" }])), redis: { sha: SHA } }));
    const ra = await executar(opcoes(new BancoFalso(40), { provedorVersao: comArquivo }));
    expect(ra.veredito).toBe("observar");
    expect(nomeia(ra, "arquivo-de-declaracoes")).toBe(true);
  });

  it("pendência rotineira de versão sem arquivo de declarações continua SEM alarme em destaque (observar só pela pendência)", async () => {
    const base = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: null }));
    for (const modo of ["pos-30min", "pos-24h"] as const) {
      const r = await executar(opcoes(new BancoFalso(40), { modo, provedorVersao: null, baseline: base }));
      expect(r.veredito, modo).toBe("observar");
      expect(r.alarmes_destacados, modo).toEqual([]);
      expect(r.pendencias_manuais.join(" "), modo).toContain("Sem prova de versão de 11 serviço(s)");
    }
    // Sem o SHA esperado do frontend também é pendência de quem rodou, não alarme.
    const sf = await executar(opcoes(new BancoFalso(40), { shaFrontend: null }));
    expect(sf.veredito).toBe("observar");
    expect(sf.alarmes_destacados).toEqual([]);
  });

  it("REGISTRO (decisão do dono de 12/12/2026, substitui a de 11/12): declaração de saúde ok digitada por pessoa sobre worker de sinal indireto sem atividade ou sem sinal definido NÃO vira ok e NÃO libera seguir", async () => {
    const b = new BancoFalso(40);
    for (const chave of ["W:campanhas", "W:distribuicao", "W:etl"]) b.respostas[chave] = SEM_ATIVIDADE;
    const r = await executar(opcoes(b));
    for (const nome of ["worker-campaigns", "worker-distribution", "worker-etl"]) {
      expect(r.servicos.find((s) => s.servico === nome && !s.verificacao.startsWith("versão")), nome).toMatchObject({ estado: "nao_verificavel", declaradoPorPessoa: true, semMedicao: true });
    }
    expect(r.veredito).toBe("observar");
    // Sem a declaração de saúde, os mesmos workers ficam não verificáveis (pendência, sem alarme).
    const sem = await executar(opcoes(b, { provedorVersao: soVersao }));
    expect(sem.veredito).toBe("observar");
    expect(sem.alarmes_destacados).toEqual([]);
  });
});

describe("sexta conferência (nit): a saída de erro da linha de comando traz o aviso de que não há caminho automático de voltar", () => {
  /** psql de mentira: identidade de leitura e resultado vazio em UTC. Sem rede e sem banco. */
  function psqlDeMentira(): string {
    const dir = mkdtempSync(join(tmpdir(), "psql-cli-"));
    writeFileSync(
      join(dir, "psql"),
      `#!/bin/sh
entrada=$(cat)
case "$entrada" in
  *current_user*) printf 'RESULT:[{"usuario":"crm_leitura","somente_leitura":"on","superusuario":false,"escrita":0}]\\n' ;;
  *) printf 'FUSO:UTC\\nRESULT:[]\\n' ;;
esac
`,
    );
    chmodSync(join(dir, "psql"), 0o755);
    return dir;
  }
  const rodarCli = (dir: string, ...args: string[]) =>
    spawnSync("npx", ["tsx", join(fileURLToPath(new URL(".", import.meta.url)), "verificar-publicacao.ts"), "--modo", "linha-de-base", "--sha", "abcf6a06e1c9", "--url-api", "http://127.0.0.1:9", "--url-frontend", "http://127.0.0.1:9", ...args], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });

  it("modo padrão: stderr traz o aviso inteiro e a linha do veredito; status 1 (observar: API não respondeu)", () => {
    const r = rodarCli(psqlDeMentira());
    expect(r.status).toBe(1);
    const linhas = r.stderr.trim().split("\n");
    const i = linhas.indexOf(AVISO_SEM_VOLTAR_AUTOMATICO);
    expect(i, r.stderr).toBeGreaterThanOrEqual(0);
    expect(linhas[i + 1]).toBe("Veredito: OBSERVAR");
    expect(r.stderr).not.toContain("MODO ANTIGO");
  });

  it("modo antigo explícito: stderr traz o aviso do modo antigo (NÃO AUTORIZADO) e o veredito marcado", () => {
    const r = rodarCli(psqlDeMentira(), "--gatilhos-metricas", "rollback-por-metrica");
    const linhas = r.stderr.trim().split("\n");
    const i = linhas.indexOf(AVISO_MODO_ANTIGO);
    expect(i, r.stderr).toBeGreaterThanOrEqual(0);
    expect(linhas[i + 1]).toBe("Veredito: OBSERVAR (MODO ANTIGO: rollback por métrica)");
    expect(r.stderr).not.toContain(AVISO_SEM_VOLTAR_AUTOMATICO);
  });
});

describe("sexta conferência: varredura geral (falha de leitura nunca dá seguir; todo observar por problema tem alarme em destaque com o nome)", () => {
  const arquivoComChave = provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: "ok" }])), redis: { sha: SHA } }));
  const cicloEtl = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: s === "worker-etl" ? "ciclo_de_quedas" : "ok", bootEm: "2026-12-15T10:05:00Z" }]))));

  // `falha` marca a leitura que NÃO foi feita (erro, permissão, rede, HTTP, relógio): nunca pode dar seguir.
  const metricas: Array<{ falha: boolean; resp: Record<string, Resposta> }> = [
    { falha: false, resp: {} },
    { falha: true, resp: { M1: new ErroBanco("canceling statement due to statement timeout", "outro") } },
    { falha: true, resp: { M3: new ErroBanco("permission denied", "permissao") } },
    { falha: false, resp: { M4: [{ org: "Cruzeiro EaD", direction: "in", agora: 100, semana_passada: 500 }] } },
    { falha: false, resp: { M4: [{ org: "Cruzeiro EaD", direction: "in", agora: 5, semana_passada: 50 }] } },
  ];
  const workers: Array<{ falha: boolean; resp: Record<string, Resposta>; naoMedido?: boolean }> = [
    { falha: false, resp: {} },
    { falha: false, resp: { "W:meta": SEM_ATIVIDADE, "W:whatsapp": SEM_ATIVIDADE, "W:automacoes": SEM_ATIVIDADE } },
    { falha: true, resp: { "W:whatsapp": new ErroBanco("connection reset", "outro") } },
    { falha: true, resp: { "W:automacoes": new ErroBanco("denied", "permissao"), "W:meta": new ErroBanco("fuso da sessão é outro", "fuso") } },
    { falha: false, resp: { "W:meta": PARADO } },
    // Sinal indireto sem atividade: sem prova de parada; só a declaração de pessoa a libera (decisão do dono, registrada no runbook).
    { falha: false, naoMedido: true, resp: { "W:campanhas": SEM_ATIVIDADE, "W:distribuicao": SEM_ATIVIDADE, "W:etl": SEM_ATIVIDADE } },
  ];
  const apis: Array<{ falha: boolean; resp: RespHttp | undefined }> = [
    { falha: false, resp: undefined },
    { falha: true, resp: { status: 503, corpo: "" } },
    { falha: false, resp: { status: 503, corpo: '{"status":"degraded"}' } },
    { falha: true, resp: new Error("aborted") },
  ];
  const frontends: Array<{ falha: boolean; resp: RespHttp | undefined }> = [
    { falha: false, resp: undefined },
    { falha: true, resp: { status: 502, corpo: "" } },
    { falha: true, resp: new Error("ECONNRESET") },
    { falha: false, resp: { status: 200, corpo: '{"revision":"d5c70e586e24"}' } },
  ];
  const relogios: Array<{ falha: boolean; resp: FalhaRelogio[] }> = [
    { falha: false, resp: [] },
    { falha: true, resp: ["erro", "ok"] },
    { falha: true, resp: ["ok", "erro"] },
    { falha: true, resp: ["erro", "erro"] },
    { falha: true, resp: ["fuso", "vazio"] },
    { falha: true, resp: ["sem_fuso", "ok"] },
  ];
  const provedores = [null, soVersao, declaracoes, arquivoComChave, cicloEtl];

  it("(a) nenhuma falha de leitura (consulta, rede, HTTP, relógio do banco em cada chamada) dá seguir; (b) todo observar por problema traz alarme em destaque não vazio com o nome", async () => {
    let total = 0;
    let seguiu = 0;
    let observarPorProblema = 0;
    for (const [im, m] of metricas.entries()) for (const [iw, w] of workers.entries()) for (const [ia, a] of apis.entries()) for (const [ife, fe] of frontends.entries()) for (const [ir, rel] of relogios.entries()) for (const [ip, prov] of provedores.entries()) {
      const b = relogioComFalhas(new BancoFalso(40), rel.resp);
      Object.assign(b.respostas, m.resp, w.resp);
      const r = await executar(opcoes(b, { fetcher: fetcherFalso({ saude: a.resp, revisao: fe.resp }), provedorVersao: prov, agora: MAQUINA_40 }));
      const rotulo = JSON.stringify([im, iw, ia, ife, ir, ip]);
      total++;

      // (a) Falha de leitura: nunca seguir (e, no modo padrão, nunca voltar). Só a combinação sem falha, sem alarme e com a declaração completa segue.
      const houveFalha = m.falha || w.falha || a.falha || fe.falha || rel.falha;
      expect(r.veredito, rotulo).not.toBe("voltar");
      if (houveFalha) expect(efetivo(r), rotulo).not.toBe("seguir");
      expect(r.veredito, rotulo).not.toBe("seguir");
      // Só sem falha, sem alarme e com arquivo ausente ou sem defeito: então só faltam as medições que a ferramenta ainda não tem.
      const podeSeguir = im === 0 && (iw === 0 || workers[iw].naoMedido === true) && ia === 0 && ife === 0 && ir === 0 && (prov === null || prov === soVersao || prov === declaracoes);
      if (efetivo(r) === "seguir") {
        seguiu++;
        expect(podeSeguir, rotulo).toBe(true);
      }

      // (b) Observar por problema (alarme, leitura que falhou ou não verificável com falha de leitura): alarme em destaque não vazio com o nome.
      const problemas = new Set([
        ...r.verificacoes.filter((v) => ["alarme", "erro", "nao_verificavel"].includes(v.estado)).map((v) => v.id),
        ...r.servicos.filter((s) => s.estado === "alarme" || s.estado === "erro" || (s.estado === "nao_verificavel" && s.falhaDeLeitura)).map((s) => s.servico),
      ]);
      if (r.veredito === "observar" && problemas.size) {
        observarPorProblema++;
        expect(r.alarmes_destacados.length, rotulo).toBeGreaterThan(0);
        for (const p of problemas) expect(nomeia(r, p), `${rotulo}: ${p}`).toBe(true);
        // (b) sétima conferência: todo alarme em destaque traz uma instrução de conferência (verbo de ação), não só o nome.
        for (const a of r.alarmes_destacados) expect(a, `${rotulo}: ${a}`).toMatch(/\b(conferir|verificar)\b/i);
      }
    }
    expect(total).toBe(metricas.length * workers.length * apis.length * frontends.length * relogios.length * provedores.length);
    // A varredura não é vazia: seguiriam (se houvesse medição) só as combinações toda boas: workers medidos ou indiretos sem atividade, com arquivo ausente, só de versão ou completo.
    expect(seguiu).toBe(2 * 3);
    expect(observarPorProblema).toBeGreaterThan(total / 2);
  }, 300_000);
});

// ---------------------------------------------------------------------------
// Sétima conferência (head 3ec04849): N1 (M11 sem linha de base válida), N2 (alarme da API degradada diz o que conferir) e detalhes
// ---------------------------------------------------------------------------
type Rel7 = Awaited<ReturnType<typeof executar>>;

/** Variações da linha de base: ausente, M11 falho nela (erro, permissão, fuso) e válida. */
type TipoBase = "sem" | "m11_erro" | "m11_permissao" | "m11_fuso" | "valida";
const TIPOS_BASE: TipoBase[] = ["sem", "m11_erro", "m11_permissao", "m11_fuso", "valida"];

async function baselineDe(tipo: TipoBase, orfasNaBase = 4): Promise<Rel7 | null> {
  if (tipo === "sem") return null;
  const b = new BancoFalso(0);
  if (tipo === "m11_erro") b.respostas.M11 = new ErroBanco("canceling statement due to statement timeout", "outro");
  else if (tipo === "m11_permissao") b.respostas.M11 = new ErroBanco("permission denied for table conversations", "permissao");
  else if (tipo === "m11_fuso") b.respostas.M11 = new ErroBanco('fuso da sessão é "America/Sao_Paulo", não UTC', "fuso");
  else b.respostas.M11 = [{ orfas: orfasNaBase }];
  return executar(opcoes(b, { modo: "linha-de-base", publicadoEm: null, provedorVersao: null }));
}

/** Minutos desde a publicação em que cada modo já tem a janela completa. */
const MIN_DO_MODO = { "pos-30min": 40, "pos-24h": 1440, "pos-rollback": 45 } as const;
const MODOS_POS = ["pos-30min", "pos-24h", "pos-rollback"] as const;
/** Depois do rollback o alvo precisa ser informado (senão M6 é não verificável): nos testes que não tratam de M6, informa-se um alvo que mantém o #407. */
const ALVO_DO_MODO = (modo: string) => (modo === "pos-rollback" ? { alvoMantem407: true } : {});

describe("sétima conferência N1: M11 sem linha de base válida é não verificável com alarme, nunca seguir", () => {
  it("a baseline de teste com M11 falho realmente não tem linha de M11 (a falha é da própria linha de base)", async () => {
    for (const tipo of ["m11_erro", "m11_permissao", "m11_fuso"] as const) {
      const base = (await baselineDe(tipo))!;
      expect(verificacao(base, "M11").linhas, tipo).toEqual([]);
      expect(["erro", "nao_verificavel"], tipo).toContain(verificacao(base, "M11").estado);
    }
    expect(verificacao((await baselineDe("valida"))!, "M11").estado).toBe("referencia");
  });

  it("sem --baseline, com 5.000 conversas órfãs: pos-24h e pos-rollback ficam não verificáveis, com alarme em destaque que nomeia M11 e manda gravar/conferir a linha de base (--baseline); observar", async () => {
    for (const modo of ["pos-24h", "pos-rollback"] as const) {
      const b = new BancoFalso(MIN_DO_MODO[modo]);
      b.respostas.M11 = [{ orfas: 5000 }];
      const r = await executar(opcoes(b, { modo }));
      const m11 = verificacao(r, "M11");
      expect(m11.estado, modo).toBe("nao_verificavel");
      expect(m11.linhas[0], modo).toMatchObject({ estado: "nao_verificavel", valor: 5000, base: null });
      expect(m11.alarmeDestacado, modo).toMatch(/^M11 \(/);
      expect(m11.alarmeDestacado, modo).toContain("--baseline");
      expect(m11.alarmeDestacado, modo).toMatch(/gravar/);
      expect(m11.alarmeDestacado, modo).toMatch(/conferir/);
      expect(r.alarmes_destacados, modo).toContain(m11.alarmeDestacado);
      expect(nomeia(r, "M11"), modo).toBe(true);
      expect(r.motivos.join(" "), modo).toContain("M11 não verificável");
      expect(r.pendencias_manuais.join(" "), modo).toContain("--baseline");
      expect(paraMarkdown(r), modo).toContain("**ALARME: M11");
      expect(r.veredito, modo).toBe("observar");
    }
  });

  it("com a linha de base falha no próprio M11 (erro, permissão ou fuso): mesma regra, em pos-24h e pos-rollback", async () => {
    for (const tipo of ["m11_erro", "m11_permissao", "m11_fuso"] as const) {
      const baseline = await baselineDe(tipo);
      for (const modo of ["pos-24h", "pos-rollback"] as const) {
        const b = new BancoFalso(MIN_DO_MODO[modo]);
        b.respostas.M11 = [{ orfas: 5000 }];
        const r = await executar(opcoes(b, { modo, baseline }));
        const rotulo = `${tipo} / ${modo}`;
        expect(verificacao(r, "M11").estado, rotulo).toBe("nao_verificavel");
        expect(verificacao(r, "M11").alarmeDestacado, rotulo).toContain("--baseline");
        expect(r.veredito, rotulo).toBe("observar");
      }
    }
  });

  it("sem baseline e com poucas órfãs (4) também não segue: o problema é a ausência de base, não o número", async () => {
    for (const modo of ["pos-24h", "pos-rollback"] as const) {
      const r = await executar(opcoes(new BancoFalso(MIN_DO_MODO[modo]), { modo }));
      expect(verificacao(r, "M11").estado, modo).toBe("nao_verificavel");
      expect(r.veredito, modo).toBe("observar");
    }
  });

  it("controle: com linha de base válida, 4 órfãs segue (sem alarme) e 5.000 órfãs contra a base 4 é alarme", async () => {
    const baseline = await baselineDe("valida", 4);
    for (const modo of ["pos-24h", "pos-rollback"] as const) {
      const ok = await executar(opcoes(new BancoFalso(MIN_DO_MODO[modo]), { modo, baseline, ...ALVO_DO_MODO(modo) }));
      expect(verificacao(ok, "M11").estado, modo).toBe("ok");
      expect(ok.alarmes_destacados, modo).toEqual([]);
      expect(efetivo(ok), modo).toBe("seguir");
      const b = new BancoFalso(MIN_DO_MODO[modo]);
      b.respostas.M11 = [{ orfas: 5000 }];
      const r = await executar(opcoes(b, { modo, baseline, ...ALVO_DO_MODO(modo) }));
      expect(verificacao(r, "M11").estado, modo).toBe("alarme");
      expect(r.veredito, modo).toBe("observar");
    }
  });

  it("pos-30min: M11 não faz parte do modo, então a linha de base não muda nada (nenhuma verificação desse modo depende dela)", async () => {
    expect(APLICAVEIS["pos-30min"].filter((id) => DEPENDEM_DA_LINHA_DE_BASE.includes(id))).toEqual([]);
    for (const tipo of TIPOS_BASE) {
      const r = await executar(opcoes(new BancoFalso(40), { modo: "pos-30min", baseline: await baselineDe(tipo) }));
      expect(verificacao(r, "M11").estado, tipo).toBe("nao_aplicavel");
      expect(efetivo(r), tipo).toBe("seguir");
    }
  });

  it("linha de base gravada em si: M11 segue como referência (o modo linha-de-base não exige base)", async () => {
    const r = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: null }));
    expect(verificacao(r, "M11")).toMatchObject({ estado: "referencia" });
    expect(verificacao(r, "M11").alarmeDestacado).toBeUndefined();
  });
});

describe("sétima conferência: varredura da linha de base (a: ausência ou falha dela nunca dá seguir depois da publicação)", () => {
  it("(a) modo x tipo de linha de base x órfãs: só segue com base válida e órfãs perto dela; em pos-30min (sem M11) a base não importa", async () => {
    let total = 0;
    let seguiu = 0;
    for (const modo of MODOS_POS) {
      const dependeNoModo = APLICAVEIS[modo].some((id) => DEPENDEM_DA_LINHA_DE_BASE.includes(id));
      for (const tipo of TIPOS_BASE) {
        const baseline = await baselineDe(tipo, 4);
        for (const orfas of [0, 4, 12, 5000]) {
          const b = new BancoFalso(MIN_DO_MODO[modo]);
          b.respostas.M11 = [{ orfas }];
          const r = await executar(opcoes(b, { modo, baseline, ...ALVO_DO_MODO(modo) }));
          const rotulo = `${modo} / base ${tipo} / ${orfas} órfãs`;
          total++;
          const baseValida = tipo === "valida";
          // Depois da publicação, onde M11 roda, sem base válida nunca segue (e nunca "ok"/"referência" em M11).
          if (dependeNoModo && !baseValida) {
            expect(efetivo(r), rotulo).not.toBe("seguir");
            expect(verificacao(r, "M11").estado, rotulo).toBe("nao_verificavel");
            expect(verificacao(r, "M11").alarmeDestacado, rotulo).toContain("--baseline");
          }
          // Com base válida (4), até 1,2x do máximo(base, 10) = 12 segue; acima disso é atenção ou alarme.
          const deveSeguir = !dependeNoModo || (baseValida && orfas <= 12);
          expect(efetivo(r) === "seguir", rotulo).toBe(deveSeguir);
          expect(r.veredito, rotulo).not.toBe("voltar");
          if (efetivo(r) === "seguir") seguiu++;
        }
      }
    }
    expect(total).toBe(MODOS_POS.length * TIPOS_BASE.length * 4);
    // pos-30min segue nas 20 combinações (sem M11); pos-24h e pos-rollback só com base válida e órfãs 0, 4 ou 12.
    expect(seguiu).toBe(20 + 3 + 3);
  });

  it("a linha de base gravada não muda o estado de nenhuma verificação fora de DEPENDEM_DA_LINHA_DE_BASE (M1 a M10 julgam por limiar ou pela base da própria consulta)", () => {
    const comBase = (v: number | null) => (_id: string, _chave: string) => v;
    const variantes: Record<string, Row[][]> = {
      M1: [[], [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 3 }]],
      M2: [[{ org: "Cruzeiro Comercial", status: "FAILED", agora: 3, base_janela: 5 }], [{ org: "Cruzeiro Comercial", status: "FAILED", agora: 30, base_janela: 2, envio_agora: 12, envio_base_janela: 1 }]],
      M3: [[{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: 4, total: 900, pct: 0.44, falhas_60: 8, total_60: 1800, pct_60: 0.44, base_pct: 0.62 }], [{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: 60, total: 300, pct: 20, falhas_60: 120, total_60: 600, pct_60: 20, base_pct: 0.5 }]],
      M4: [[{ org: "Cruzeiro EaD", direction: "in", agora: 480, semana_passada: 500 }], [{ org: "Cruzeiro EaD", direction: "in", agora: 100, semana_passada: 500 }], [{ org: "Cruzeiro EaD", direction: "in", agora: 5, semana_passada: 50 }]],
      M5: [[{ org: "Cruzeiro EaD", agente: "149c50", turnos: 90, erros_provedor: 0, erros_aplicacao: 0, turnos_semana_passada: 95, hora_brt: 10 }], [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 30, erros_provedor: 0, erros_aplicacao: 6, turnos_semana_passada: 300, turnos_60: 50, turnos_semana_passada_60: 600, hora_brt: 10 }]],
      M6: [[{ cruzados: 0, total: 1200 }], [{ cruzados: 5, total: 1200 }]],
      M7: [[{ org: "Cruzeiro EaD", retidas: 2 }], [{ org: "Cruzeiro EaD", retidas: 30 }]],
      M8: [[{ org: "Cruzeiro EaD", agente: "149c50", turnos: 1700, transf_conferencia: 15, pct_transf: 30 }], [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 1700, transf_conferencia: 50, pct_transf: 40 }]],
      M9: [[{ codigo: "rewrite_timeout", passo: "query_rewrite", n: 10, turnos_total: 1000 }], [{ codigo: "rewrite_timeout", passo: "query_rewrite", n: 80, turnos_total: 1000 }]],
      M10: [[{ org: "Cruzeiro EaD", turnos_com_bloqueio: 3 }], [{ org: "Cruzeiro EaD", turnos_com_bloqueio: 3000 }]],
      M11: [[{ orfas: 4 }], [{ orfas: 5000 }]],
    };
    expect(Object.keys(variantes).sort()).toEqual(Object.keys(AVALIADORES).sort());
    const dependem: string[] = [];
    for (const [id, conjuntos] of Object.entries(variantes)) {
      for (const modo of ["pos-30min", "pos-24h", "pos-rollback"] as const) {
        for (const rows of conjuntos) {
          const estados = (v: number | null) => AVALIADORES[id](rows, { modo, decorridoMin: 1440, baseline: comBase(v), janelaMin: 30 }).linhas.map((l) => l.estado);
          const [semBase, baseBaixa, baseAlta] = [estados(null), estados(1), estados(100000)];
          if (JSON.stringify(semBase) !== JSON.stringify(baseBaixa) || JSON.stringify(semBase) !== JSON.stringify(baseAlta)) dependem.push(id);
        }
      }
    }
    expect([...new Set(dependem)].sort()).toEqual([...DEPENDEM_DA_LINHA_DE_BASE].sort());
  });
});

describe("sétima conferência N2: alarme da API degradada diz o que conferir", () => {
  it("o alarme de API degradada traz a ação: conferir banco e Redis no provedor e o log da API", async () => {
    for (const saude of [{ status: 503, corpo: '{"status":"degraded"}' }, SAUDE_BANCO]) {
      const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude }) }));
      expect(r.veredito).toBe("observar");
      const a = r.alarmes_destacados.find((x) => x.startsWith("API degradada"))!;
      expect(a).toContain("conferir banco e Redis no provedor e o log da API");
      expect(a).toContain("voltar a publicação pode não resolver");
    }
  });

  it("todo alarme em destaque de qualquer origem conhecida traz verbo de conferência (conferir ou verificar), em todos os modos", async () => {
    const cenarios: Array<[string, (b: BancoFalso) => Partial<OpcoesExecucao>]> = [
      ["API degradada", () => ({ fetcher: fetcherFalso({ saude: { status: 503, corpo: '{"status":"degraded"}' } }) })],
      ["API drenando", () => ({ fetcher: fetcherFalso({ saude: { status: 200, corpo: '{"status":"draining"}' } }) })],
      ["API sem resposta", () => ({ fetcher: fetcherFalso({ saude: new Error("aborted") }) })],
      ["frontend ilegível", () => ({ fetcher: fetcherFalso({ revisao: { status: 502, corpo: "" } }) })],
      ["frontend diferente", () => ({ fetcher: fetcherFalso({ revisao: { status: 200, corpo: '{"revision":"d5c70e586e24"}' } }) })],
      ["meta parada", (b) => {
        b.respostas["W:meta"] = PARADO;
        return {};
      }],
      ["meta sem org", (b) => {
        b.respostas["W:meta"] = vivo({ atrasados: 0, sem_org_atrasados: 60 });
        return {};
      }],
      ["worker sem atividade", (b) => {
        b.respostas["W:whatsapp"] = SEM_ATIVIDADE;
        return {};
      }],
      ["worker com erro", (b) => {
        b.respostas["W:automacoes"] = new ErroBanco("x", "outro");
        return {};
      }],
      ["fila do whatsapp", (b) => {
        b.respostas["W:whatsapp"] = vivo({ pendentes_antigas: 30 });
        return {};
      }],
      ["M1 com erro", (b) => {
        b.respostas.M1 = new ErroBanco("timeout", "outro");
        return {};
      }],
      ["M3 sem permissão", (b) => {
        b.respostas.M3 = new ErroBanco("denied", "permissao");
        return {};
      }],
      ["M4 em alarme", (b) => {
        b.respostas.M4 = [{ org: "Cruzeiro EaD", direction: "in", agora: 100, semana_passada: 500 }];
        return {};
      }],
      ["M4 sem amostra", (b) => {
        b.respostas.M4 = [{ org: "Cruzeiro EaD", direction: "in", agora: 5, semana_passada: 50 }];
        return {};
      }],
      ["M6 sem eventos com alvo sem #407", (b) => {
        b.respostas.M6 = [{ cruzados: 0, total: 0 }];
        return {};
      }],
      ["M11 sem base", () => ({})],
      ["declarações com chave desconhecida", () => ({ provedorVersao: provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log", saude: "ok" }])), redis: { sha: SHA } })) })],
    ];
    for (const modo of MODOS_POS) {
      for (const [nome, montar] of cenarios) {
        const b = new BancoFalso(MIN_DO_MODO[modo]);
        const extra = montar(b);
        const r = await executar(opcoes(b, { modo, ...(nome.startsWith("M6") ? { alvoMantem407: false } : {}), ...extra }));
        const rotulo = `${modo}: ${nome}`;
        expect(r.veredito, rotulo).not.toBe("voltar");
        if (r.veredito === "observar" && r.alarmes_destacados.length) {
          for (const a of r.alarmes_destacados) expect(a, `${rotulo}: ${a}`).toMatch(/\b(conferir|verificar)\b/i);
        }
      }
    }
  });
});

describe("sétima conferência (detalhes): relógio do banco com a mesma leitura de data; alarme do M4 diz o que conferir", () => {
  it("hora do banco SEM fuso explícito é ilegível (não é lida no fuso da máquina): observar, alarme, aproximação", async () => {
    for (const falhas of [["sem_fuso", "ok"], ["ok", "sem_fuso"], ["sem_fuso", "sem_fuso"]] as FalhaRelogio[][]) {
      const r = await executar(opcoes(relogioComFalhas(new BancoFalso(40), falhas), { agora: MAQUINA_40 }));
      const rotulo = falhas.join("/");
      expect(r.veredito, rotulo).toBe("observar");
      expect(r.alarmes_destacados, rotulo).toContain(ALARME_RELOGIO);
      const item = relogio(r)[0];
      expect(item.detalhe, rotulo).toContain("hora ilegível");
      expect(item.detalhe, rotulo).toContain("sem fuso explícito");
      if (falhas[0] === "sem_fuso") {
        expect(r.momento_db, rotulo).toBeNull();
        expect(r.decorrido_aproximado, rotulo).toBe(true);
      }
    }
  });

  it("hora do banco com fuso explícito (Z, +00:00, fração de segundo) continua lida: segue, sem aproximação", async () => {
    for (const forma of ["2026-12-15T10:40:00Z", "2026-12-15T10:40:00.123456+00:00", "2026-12-15 10:40:00+00:00", "2026-12-15T07:40:00-03:00"]) {
      const b = new BancoFalso(40);
      const consultar = b.consultar.bind(b);
      b.consultar = async (sql: string) => (!/^-- id: M\d+/m.test(sql) && /SELECT now\(\)/.test(sql) ? [{ agora: forma }] : consultar(sql));
      const r = await executar(opcoes(b, { agora: MAQUINA_40 }));
      expect(r.decorrido_aproximado, forma).toBe(false);
      expect(r.decorrido_min, forma).toBeCloseTo(40, 0);
      expect(efetivo(r), forma).toBe("seguir");
    }
  });

  it("M4: falta a linha de entrada de uma org principal (sem mensagem agora nem na semana passada): o alarme manda conferir se a org está recebendo mensagens e repetir com janela maior, não só 'permissões'", async () => {
    const b = new BancoFalso(40);
    b.respostas.M4 = [
      { org: "Cruzeiro EaD", direction: "in", agora: 480, semana_passada: 500 },
      { org: "Cruzeiro Comercial", direction: "in", agora: 700, semana_passada: 720 },
    ];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M4").linhas.find((l) => l.chave === "Dna Work|in")).toMatchObject({ estado: "nao_verificavel" });
    const a = verificacao(r, "M4").alarmeDestacado!;
    expect(a).toMatch(/^M4 \(/);
    expect(a).toContain("Dna Work|in");
    expect(a).toMatch(/conferir se essas orgs estão recebendo mensagens/);
    expect(a).toContain("webhook da Meta");
    expect(a).toContain("--janela-m4");
    expect(a).not.toContain("permissões");
    expect(r.alarmes_destacados).toContain(a);
    expect(r.veredito).toBe("observar");
  });

  it("M4 com amostra pequena na semana passada: mesmo alarme orientado; a consulta que falha por permissão continua mandando conferir permissões", async () => {
    const b = new BancoFalso(40);
    b.respostas.M4 = [{ org: "Cruzeiro EaD", direction: "in", agora: 5, semana_passada: 50 }];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M4").alarmeDestacado).toContain("Cruzeiro EaD|in");
    expect(verificacao(r, "M4").alarmeDestacado).toContain("--janela-m4");
    const p = new BancoFalso(40);
    p.respostas.M4 = new ErroBanco("permission denied", "permissao");
    const rp = await executar(opcoes(p));
    expect(verificacao(rp, "M4").alarmeDestacado).toContain("conferir as permissões");
  });
});

// ---------------------------------------------------------------------------
// Oitava conferência (decisões do dono de 12/12/2026): P1, M6 sem o alvo do rollback
// ---------------------------------------------------------------------------
describe("oitava conferência P1: depois do rollback sem o alvo informado, M6 é não verificável e bloqueia seguir", () => {
  it("12 combinações (cruzados e total) sem o alvo: M6 não verificável, alarme em destaque que nomeia M6 e a opção, nunca seguir", async () => {
    let n = 0;
    for (const cruzados of [0, 1, 5, 300]) {
      for (const total of [0, 100, 1200]) {
        const b = new BancoFalso(45);
        b.respostas.M6 = [{ cruzados, total }];
        const r = await executar(opcoes(b, { modo: "pos-rollback" }));
        const rotulo = `cruzados=${cruzados} total=${total}`;
        expect(verificacao(r, "M6").estado, rotulo).toBe("nao_verificavel");
        const a = verificacao(r, "M6").alarmeDestacado!;
        expect(a, rotulo).toMatch(/^M6 \(/);
        expect(a, rotulo).toContain("--rollback-mantem-407");
        expect(a, rotulo).toContain("rodar de novo");
        expect(r.alarmes_destacados, rotulo).toContain(a);
        expect(r.motivos.join(" "), rotulo).toContain("M6 não verificável");
        expect(r.veredito, rotulo).toBe("observar");
        expect(efetivo(r), rotulo).toBe("observar");
        n++;
      }
    }
    expect(n).toBe(12);
  });

  it("com o alvo informado (sim ou nao) o alarme some e M6 volta a julgar; na linha de base continua referência", async () => {
    const b = new BancoFalso(45);
    b.respostas.M6 = [{ cruzados: 60, total: 500 }];
    const sem = await executar(opcoes(b, { modo: "pos-rollback", alvoMantem407: false }));
    expect(verificacao(sem, "M6").estado).toBe("ok");
    expect(verificacao(sem, "M6").alarmeDestacado).toBeUndefined();
    const mantem = await executar(opcoes(b, { modo: "pos-rollback", alvoMantem407: true }));
    expect(verificacao(mantem, "M6").estado).toBe("alarme");
    const base = await executar(opcoes(b, { modo: "linha-de-base", publicadoEm: null }));
    expect(verificacao(base, "M6").estado).toBe("referencia");
    expect(verificacao(base, "M6").alarmeDestacado).toBeUndefined();
  });

  it("a pendência manual diz que M6 fica não verificável e que o veredito não passa de observar", async () => {
    const r = await executar(opcoes(new BancoFalso(45), { modo: "pos-rollback" }));
    const p = r.pendencias_manuais.find((x) => x.includes("--rollback-mantem-407"))!;
    expect(p).toContain("NÃO VERIFICÁVEL");
    expect(p).toContain("OBSERVAR");
  });
});

// ---------------------------------------------------------------------------
// Oitava conferência (decisões do dono de 12/12/2026): P2, baixo volume não gera queda, mas a limitação fica explícita
// ---------------------------------------------------------------------------
describe("oitava conferência P2: baixo volume não gera alarme nem diagnóstico de queda; a limitação de observabilidade fica explícita", () => {
  const TITULO = "Limitações de observabilidade desta execução";
  /** M5 com volume suficiente (base de 30 min >= 100 e de 60 min >= 200): nada deixa de ser julgado. */
  const M5_VOLUME_OK: Row[] = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 110, pct_transf: 26, ...ERROS(0, 0, 0), p95_ms: 9000, transf_conferencia: 1, turnos_semana_passada: 120, turnos_60: 220, turnos_semana_passada_60: 240, hora_brt: 10 }];
  const M5_POUCO: Row[] = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 3, pct_transf: 26, ...ERROS(0, 0, 0), p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: 40, turnos_60: 6, turnos_semana_passada_60: 70, hora_brt: 3 }];
  const bancoSemLimitacao = (min = 40) => {
    const b = new BancoFalso(min);
    b.respostas.M5 = M5_VOLUME_OK;
    return b;
  };

  it("M5: base do total abaixo do mínimo (40 contra 100) com queda aparente de 92%: sem alarme, sem queda, sem gatilho; nota padronizada e limitação listada", async () => {
    const b = new BancoFalso(40);
    b.respostas.M5 = M5_POUCO;
    const r = await executar(opcoes(b));
    const m5 = verificacao(r, "M5");
    expect(m5.estado).toBe("ok");
    expect(m5.linhas.find((l) => l.chave === "TOTAL|todos")).toBeUndefined();
    expect(m5.alarmeDestacado).toBeUndefined();
    expect(m5.resumo).toContain("volume insuficiente para julgar queda: 40 na janela, mínimo 100");
    expect(r.alarmes_humanos).toEqual([]);
    expect(r.gatilhos_rollback.find((g) => g.id === "G3")!.situacao).not.toBe(true);
    expect(r.limitacoes_observabilidade).toContainEqual({ verificacao: "M5", chave: "TOTAL|todos", nota: "volume insuficiente para julgar queda: 40 na janela, mínimo 100", n: 40, minimo: 100, base: expect.stringContaining("semana passada") });
    // O veredito não muda por causa da limitação: mesmos motivos e mesmo veredito de uma execução com volume suficiente.
    const normal = await executar(opcoes(bancoSemLimitacao()));
    expect(r.veredito).toBe(normal.veredito);
    expect(r.motivos).toEqual(normal.motivos);
  });

  it("M5: queda de 30 min com base de 60 min abaixo de 200: o alarme da queda de 30 min continua, a falta de confirmação vira nota padronizada e limitação", async () => {
    const b = new BancoFalso(70);
    b.respostas.M5 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 20, pct_transf: 26, ...ERROS(0, 0, 0), p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: 150, turnos_60: 40, turnos_semana_passada_60: 150, hora_brt: 10 }];
    const r = await executar(opcoes(b));
    const total = verificacao(r, "M5").linhas.find((l) => l.chave === "TOTAL|todos")!;
    expect(total.estado).toBe("alarme");
    expect(total.nota).toContain("volume insuficiente para julgar queda: 150 na janela, mínimo 200");
    expect(r.limitacoes_observabilidade).toContainEqual(expect.objectContaining({ verificacao: "M5", chave: "TOTAL|todos (60 min)", n: 150, minimo: 200 }));
    expect(r.alarmes_humanos).toEqual([]);
  });

  it("M4: saída e org não principal com amostra pequena na semana passada: estado ok, sem alarme nem queda, nota padronizada, G2 intacto, limitação listada", async () => {
    const b = bancoSemLimitacao();
    b.respostas.M4 = [
      { org: "Cruzeiro EaD", direction: "in", agora: 480, semana_passada: 500 },
      { org: "Cruzeiro EaD", direction: "out", agora: 3, semana_passada: 40 },
      { org: "Cruzeiro Comercial", direction: "in", agora: 700, semana_passada: 720 },
      { org: "Dna Work", direction: "in", agora: 260, semana_passada: 250 },
      { org: "Empresa Pequena", direction: "in", agora: 1, semana_passada: 30 },
    ];
    const r = await executar(opcoes(b));
    const m4 = verificacao(r, "M4");
    for (const chave of ["Cruzeiro EaD|out", "Empresa Pequena|in"]) {
      const l = m4.linhas.find((x) => x.chave === chave)!;
      expect(l.estado, chave).toBe("ok");
      expect(l.nota, chave).toContain(`volume insuficiente para julgar queda: ${chave === "Cruzeiro EaD|out" ? 40 : 30} na janela, mínimo 200`);
    }
    expect(m4.estado).toBe("ok");
    expect(m4.alarmeDestacado).toBeUndefined();
    expect(r.gatilhos_rollback.find((g) => g.id === "G2")!.situacao).toBe(false);
    expect(r.limitacoes_observabilidade!.map((l) => `${l.verificacao}|${l.chave}|${l.n}|${l.minimo}`).sort()).toEqual(["M4|Cruzeiro EaD|out|40|200", "M4|Empresa Pequena|in|30|200"]);
    expect(r.alarmes_destacados).toEqual([]);
  });

  it("M4: entrada de org principal sem amostra continua não verificável (estado e alarme não mudam) e também entra na seção de limitações", async () => {
    const b = bancoSemLimitacao();
    b.respostas.M4 = [
      { org: "Cruzeiro EaD", direction: "in", agora: 5, semana_passada: 50 },
      { org: "Cruzeiro Comercial", direction: "in", agora: 700, semana_passada: 720 },
    ];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M4").linhas.find((l) => l.chave === "Cruzeiro EaD|in")).toMatchObject({ estado: "nao_verificavel" });
    expect(verificacao(r, "M4").linhas.find((l) => l.chave === "Cruzeiro EaD|in")!.nota).toContain("volume insuficiente para julgar queda: 50 na janela, mínimo 200");
    expect(verificacao(r, "M4").linhas.find((l) => l.chave === "Dna Work|in")!.nota).toContain("volume insuficiente para julgar queda: 0 na janela, mínimo 200");
    expect(verificacao(r, "M4").alarmeDestacado).toContain("--janela-m4");
    expect(r.limitacoes_observabilidade!.map((l) => `${l.chave}|${l.n}`).sort()).toEqual(["Cruzeiro EaD|in|50", "Dna Work|in|0"]);
    expect(r.veredito).toBe("observar");
  });

  it("M3: atendimento com menos de 20 envios na janela (5) e 3 falhas: não julga a taxa (estado ok), nota padronizada, limitação listada; com 900 envios não há limitação", async () => {
    const b = bancoSemLimitacao();
    b.respostas.M3 = [{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: 3, total: 5, pct: 60, falhas_60: 3, total_60: 9, pct_60: 33, base_pct: 0.3 }];
    const r = await executar(opcoes(b));
    const l = verificacao(r, "M3").linhas[0];
    expect(l.estado).toBe("ok");
    expect(l.nota).toBe("volume insuficiente para julgar falha de envio: 5 na janela, mínimo 20");
    expect(verificacao(r, "M3").alarmeDestacado).toBeUndefined();
    expect(r.alarmes_humanos).toEqual([]);
    expect(r.limitacoes_observabilidade).toContainEqual(expect.objectContaining({ verificacao: "M3", chave: "Cruzeiro EaD|atendimento", n: 5, minimo: 20 }));
    const normal = await executar(opcoes(bancoSemLimitacao()));
    expect(normal.limitacoes_observabilidade).toBeUndefined();
    expect(verificacao(normal, "M3").linhas[0].nota).toBeUndefined();
  });

  it("a seção só aparece quando há item: no Markdown e no JSON, e sem item nenhuma das duas existe", async () => {
    const sem = await executar(opcoes(bancoSemLimitacao()));
    expect(sem.limitacoes_observabilidade).toBeUndefined();
    expect("limitacoes_observabilidade" in JSON.parse(JSON.stringify(sem))).toBe(false);
    expect(paraMarkdown(sem)).not.toContain(TITULO);

    const b = new BancoFalso(40);
    b.respostas.M5 = M5_POUCO;
    const com = await executar(opcoes(b));
    const md = paraMarkdown(com);
    expect(md).toContain(`## ${TITULO}`);
    expect(md).toMatch(/\| M5 \| TOTAL\\\|todos \| volume insuficiente para julgar queda: 40 na janela, mínimo 100 \|/);
    expect(md).toContain("não altera o veredito");
    const json = JSON.parse(JSON.stringify(com)) as { limitacoes_observabilidade: Array<{ verificacao: string; n: number; minimo: number }> };
    expect(json.limitacoes_observabilidade).toEqual([expect.objectContaining({ verificacao: "M5", n: 40, minimo: 100 })]);
  });

  it("varredura: baixo volume em M3, M4 e M5 nunca muda estado, alarmes, gatilhos nem veredito em relação ao mesmo cenário com volume suficiente", async () => {
    let n = 0;
    for (const modo of ["pos-30min"] as const) {
      for (const sp of [0, 1, 40, 199]) {
        for (const agoraM4 of [0, 1, 3]) {
          for (const total of [1, 5, 19]) {
            const b = bancoSemLimitacao(MIN_DO_MODO[modo]);
            b.respostas.M4 = [
              { org: "Cruzeiro EaD", direction: "in", agora: 480, semana_passada: 500 },
              { org: "Cruzeiro EaD", direction: "out", agora: agoraM4, semana_passada: sp },
              { org: "Cruzeiro Comercial", direction: "in", agora: 700, semana_passada: 720 },
              { org: "Dna Work", direction: "in", agora: 260, semana_passada: 250 },
              { org: "Outra", direction: "in", agora: agoraM4, semana_passada: sp },
            ];
            b.respostas.M3 = [{ org: "Cruzeiro EaD", categoria: "atendimento", falhas: total, total, pct: 100, falhas_60: total, total_60: total, pct_60: 100, base_pct: 0.3 }];
            const r = await executar(opcoes(b, { modo }));
            const rotulo = `${modo} sp=${sp} agora=${agoraM4} envios=${total}`;
            expect(verificacao(r, "M4").estado, rotulo).toBe("ok");
            expect(verificacao(r, "M3").estado, rotulo).toBe("ok");
            expect(r.gatilhos_rollback.filter((g) => g.situacao === true), rotulo).toEqual([]);
            expect(r.alarmes_humanos, rotulo).toEqual([]);
            expect(r.alarmes_destacados, rotulo).toEqual([]);
            expect(efetivo(r), rotulo).toBe("seguir");
            n++;
          }
        }
      }
    }
    expect(n).toBe(36);
  });
});

// ---------------------------------------------------------------------------
// Oitava conferência (decisões do dono de 12/12/2026): P3, declaração digitada nunca muda estado nem libera seguir
// ---------------------------------------------------------------------------
describe("oitava conferência P3: declaração digitada por pessoa nunca muda estado de serviço nem de verificação e nunca libera seguir", () => {
  const ANOTACAO = "declarado por pessoa: não é prova medida";
  const BOOT_OK = "2026-12-15T10:05:00Z";
  const SEM_MEDICAO = ["api-public", "crm-mcp", "worker-leads", "worker-baileys"];
  const completo = (extra: Record<string, unknown> = {}) => provedorDeArquivo(JSON.stringify({ ...Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", bootEm: BOOT_OK }])), ...extra }));
  const item = (r: RelatorioJson, nome: string, inicio: string) => r.servicos.find((s) => s.servico === nome && s.verificacao.startsWith(inicio))!;

  it("saúde ok digitada para serviço sem medição possível: continua não verificável, o detalhe só anota; o veredito não passa de observar, em qualquer modo", async () => {
    for (const modo of ["pos-30min", "pos-24h", "pos-rollback"] as const) {
      const b = new BancoFalso(MIN_DO_MODO[modo]);
      // Workers de sinal indireto sem atividade também são serviços sem medição.
      b.respostas["W:campanhas"] = SEM_ATIVIDADE;
      b.respostas["W:distribuicao"] = SEM_ATIVIDADE;
      b.respostas["W:etl"] = SEM_ATIVIDADE;
      const r = await executar(opcoes(b, { modo, provedorVersao: completo(), baseline: await baselineDe("valida", 4), ...ALVO_DO_MODO(modo) }));
      for (const nome of [...SEM_MEDICAO, "worker-campaigns", "worker-distribution", "worker-etl"]) {
        const s = r.servicos.find((x) => x.servico === nome && !x.verificacao.startsWith("versão"))!;
        expect(s.estado, `${modo} ${nome}`).toBe("nao_verificavel");
        expect(s.detalhe, `${modo} ${nome}`).toContain(ANOTACAO);
        expect(s.declaradoPorPessoa, `${modo} ${nome}`).toBe(true);
        expect(r.motivos.join(" "), `${modo} ${nome}`).toContain(`${nome}: saúde não verificada`);
      }
      expect(r.veredito, modo).toBe("observar");
    }
  });

  it("versão digitada que confere (com data de boot válida) NÃO vira ok: não verificável com a anotação; SHA diferente com data válida também não vira alarme de estado, só alarme em destaque", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: completo({ "worker-etl": { sha: "f4fd2c96ef23", fonte: "log de boot", saude: "ok", bootEm: BOOT_OK } }) }));
    for (const nome of TODOS) {
      const v = item(r, nome, "versão");
      expect(v.estado, nome).toBe("nao_verificavel");
      expect(v.detalhe, nome).toContain(ANOTACAO);
      expect(v.declaradoPorPessoa, nome).toBe(true);
    }
    expect(item(r, "worker-etl", "versão").alarmeDestacado).toContain("difere da esperada");
    expect(item(r, "api", "versão").alarmeDestacado).toBeUndefined();
    expect(r.veredito).toBe("observar");
    expect(r.motivos.join(" ")).toContain("api: sem prova de versão");
  });

  it("ciclo de quedas digitado: o estado do serviço fica o da medição (não vira alarme por declaração); o alarme em destaque continua e o veredito é observar", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: completo({ "worker-etl": { sha: SHA, fonte: "log de boot", saude: "ciclo_de_quedas", bootEm: BOOT_OK } }) }));
    const etl = item(r, "worker-etl", "contacts");
    expect(etl.estado).toBe("ok");
    expect(etl.cicloDeclarado).toBe(true);
    expect(etl.declaradoPorPessoa).toBe(true);
    expect(etl.alarmeDestacado).toContain("ciclo de quedas DECLARADO");
    expect(etl.detalhe).toContain(ANOTACAO);
    expect(r.alarmes_destacados.join(" ")).toContain("ciclo de quedas DECLARADO");
    expect(r.veredito).toBe("observar");
  });

  it("a pendência nomeia o que falta medir de cada serviço e diz que o resultado máximo é observar enquanto houver serviço sem medição", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: completo() }));
    const saude = r.pendencias_manuais.find((p) => p.startsWith("Saúde sem medição automática"))!;
    expect(saude).toContain("OBSERVAR");
    expect(saude).toContain("NÃO libera");
    for (const nome of SEM_MEDICAO) expect(saude).toContain(nome);
    expect(saude).toMatch(/api-public[^;]*endpoint/);
    expect(saude).toMatch(/worker-leads[^;]*sinal de vida/);
    expect(saude).toContain("#423");
    const versao = r.pendencias_manuais.find((p) => p.startsWith("Sem prova de versão"))!;
    expect(versao).toContain("11 serviço(s)");
    expect(versao).toContain("OBSERVAR");
    expect(versao).toContain("#423");
  });

  it("seguir não sai em pos-30min, pos-24h nem pos-rollback com a declaração mais completa e tudo o mais perfeito; só a linha de base (que não autoriza publicar) pode seguir", async () => {
    for (const modo of ["pos-30min", "pos-24h", "pos-rollback"] as const) {
      const r = await executar(opcoes(new BancoFalso(MIN_DO_MODO[modo]), { modo, provedorVersao: completo(), baseline: await baselineDe("valida", 4), ...ALVO_DO_MODO(modo) }));
      expect(r.veredito, modo).toBe("observar");
      expect(r.alarmes_destacados, modo).toEqual([]);
      expect(efetivo(r), modo).toBe("seguir");
    }
    const base = await executar(opcoes(new BancoFalso(0), { modo: "linha-de-base", publicadoEm: null, provedorVersao: null }));
    expect(efetivo(base)).toBe("seguir");
  });

  it("o que ainda levaria a seguir: se TODOS os serviços tivessem medição ok (frente #423), a decisão seguiria; qualquer um sem medição segura em observar", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: completo() }));
    const medidosOk = r.servicos.map((s) => ({ ...s, estado: "ok" as const, alarmeDestacado: undefined }));
    expect(decidir("pos-30min", r.verificacoes, r.gatilhos_rollback, medidosOk).veredito).toBe("seguir");
    for (const i of medidosOk.keys()) {
      const um = medidosOk.map((s, j) => (j === i ? { ...s, estado: "nao_verificavel" as const } : s));
      expect(decidir("pos-30min", r.verificacoes, r.gatilhos_rollback, um).veredito, um[i].servico).toBe("observar");
    }
  });

  // -- Varredura: nenhuma combinação de declarações digitadas muda o veredito para seguir nem para voltar, nem troca estado --------------
  const VARIANTES: Record<string, unknown> = {
    ok: { sha: SHA, fonte: "log", saude: "ok", bootEm: BOOT_OK },
    soVersao: { sha: SHA, fonte: "log" },
    texto: SHA,
    prefixo8: { sha: SHA.slice(0, 8), fonte: "log", saude: "ok", bootEm: BOOT_OK },
    shaDiferente: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok", bootEm: BOOT_OK },
    shaDiferenteSemData: { sha: "f4fd2c96ef23", fonte: "log", saude: "ok" },
    shaInvalido: { sha: "latest", fonte: "log", saude: "ok", bootEm: BOOT_OK },
    shaCurto: { sha: "abcf6a0", fonte: "log", saude: "ok" },
    ciclo: { sha: SHA, fonte: "log", saude: "ciclo_de_quedas", bootEm: BOOT_OK },
    cicloSemData: { sha: SHA, fonte: "log", saude: "ciclo_de_quedas" },
    bootAntigo: { sha: SHA, fonte: "log", saude: "ok", bootEm: "2026-12-14T10:00:00Z" },
    bootFuturo: { sha: SHA, fonte: "log", saude: "ok", bootEm: "2026-12-16T10:05:00Z" },
    bootSemFuso: { sha: SHA, fonte: "log", saude: "ok", bootEm: "2026-12-15T10:05:00" },
    bootIlegivel: { sha: SHA, fonte: "log", saude: "ok", bootEm: "ontem" },
    saudeDesconhecida: { sha: SHA, fonte: "log", saude: "OK", bootEm: BOOT_OK },
    campoExtra: { sha: SHA, fonte: "log", saude: "ok", bootEm: BOOT_OK, medido: true, estado: "ok", veredito: "seguir" },
  };
  const ARQUIVOS: Array<[string, Record<string, unknown>]> = [
    ...Object.entries(VARIANTES).map(([nome, v]) => [`todos:${nome}`, Object.fromEntries(TODOS.map((s) => [s, v]))] as [string, Record<string, unknown>]),
    ...TODOS.flatMap((s) => Object.entries(VARIANTES).map(([nome, v]) => [`${s}:${nome}`, { ...Object.fromEntries(TODOS.map((x) => [x, VARIANTES.ok])), [s]: v }] as [string, Record<string, unknown>])),
    ["frontend:ciclo", { ...Object.fromEntries(TODOS.map((x) => [x, VARIANTES.ok])), frontend: VARIANTES.ciclo }],
    ["frontend:ok", { ...Object.fromEntries(TODOS.map((x) => [x, VARIANTES.ok])), frontend: VARIANTES.ok }],
    ["chave desconhecida", { ...Object.fromEntries(TODOS.map((x) => [x, VARIANTES.ok])), "worker-x": VARIANTES.ok }],
    ["serviços ausentes", { api: VARIANTES.ok }],
    ["vazio", {}],
  ];

  it("varredura: nenhuma combinação de declarações (saúde, versão, boot, campos extras) muda o veredito para seguir nem para voltar, nem troca o estado de qualquer serviço ou verificação, em relação à mesma execução sem o arquivo", async () => {
    const SEM_ATIV = { "W:campanhas": SEM_ATIVIDADE, "W:distribuicao": SEM_ATIVIDADE, "W:etl": SEM_ATIVIDADE, "W:meta": SEM_ATIVIDADE };
    const ambientes: Array<{ nome: string; modo: "linha-de-base" | "pos-30min" | "pos-24h" | "pos-rollback"; resp: Record<string, Resposta>; metricas?: "observacao" | "rollback-por-metrica"; api?: { status: number; corpo: string } }> = [];
    for (const modo of ["linha-de-base", "pos-30min", "pos-24h", "pos-rollback"] as const) {
      ambientes.push({ nome: `${modo}/tudo bom`, modo, resp: {} });
      ambientes.push({ nome: `${modo}/workers sem atividade`, modo, resp: SEM_ATIV });
      ambientes.push({ nome: `${modo}/API degradada`, modo, resp: {}, api: { status: 503, corpo: '{"status":"degraded"}' } });
      ambientes.push({ nome: `${modo}/M1 bloqueio no SAC, modo antigo`, modo, resp: { M1: [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 30 }] }, metricas: "rollback-por-metrica" });
    }
    const chaveItem = (s: { servico: string; verificacao: string }) => `${s.servico}|${s.verificacao}`;
    const baseline = await baselineDe("valida", 4);
    let n = 0;
    let comSeguirSemArquivo = 0;
    for (const amb of ambientes) {
      const minutos = amb.modo === "linha-de-base" ? 0 : MIN_DO_MODO[amb.modo];
      const rodar = async (provedorVersao: ReturnType<typeof provedorDeArquivo> | null) => {
        const b = new BancoFalso(minutos);
        Object.assign(b.respostas, amb.resp);
        return executar(opcoes(b, { modo: amb.modo, publicadoEm: amb.modo === "linha-de-base" ? null : PUBLICADO, provedorVersao, baseline: amb.modo === "linha-de-base" ? null : baseline, fetcher: fetcherFalso({ saude: amb.api }), modoMetricas: amb.metricas, ...ALVO_DO_MODO(amb.modo) }));
      };
      const sem = await rodar(null);
      if (sem.veredito === "seguir") comSeguirSemArquivo++;
      // Depois da publicação nenhuma execução sem medição completa segue (nem sem arquivo).
      if (amb.modo !== "linha-de-base") expect(sem.veredito, amb.nome).not.toBe("seguir");
      const estadosSem = new Map(sem.servicos.map((s) => [chaveItem(s), s.estado]));
      const verifSem = new Map(sem.verificacoes.map((v) => [v.id, v.estado]));
      for (const [nomeArq, arq] of ARQUIVOS) {
        const r = await rodar(provedorDeArquivo(JSON.stringify(arq)));
        const rotulo = `${amb.nome} / ${nomeArq}`;
        if (r.veredito === "seguir") expect(efetivo(sem), rotulo).toBe("seguir");
        if (r.veredito === "voltar") expect(sem.veredito, rotulo).toBe("voltar");
        if (amb.modo !== "linha-de-base") expect(r.veredito, rotulo).not.toBe("seguir");
        for (const s of r.servicos) {
          if (s.servico === "arquivo-de-declaracoes") continue;
          expect(s.estado, `${rotulo} / ${chaveItem(s)}`).toBe(estadosSem.get(chaveItem(s)));
        }
        for (const v of r.verificacoes) expect(v.estado, `${rotulo} / ${v.id}`).toBe(verifSem.get(v.id));
        n++;
      }
    }
    expect(n).toBe(ambientes.length * ARQUIVOS.length);
    // A varredura não é vazia: sem arquivo a linha de base limpa segue (e só ela), e o modo antigo é o único que chega a voltar.
    expect(comSeguirSemArquivo).toBeGreaterThan(0);
  }, 180_000);
});
