import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ConexaoNaoELeituraError, ErroBanco, PsqlBanco, garantirLeitura, type Banco, type IdentidadeBanco } from "./banco";
import { carregarConsultas, lintSql } from "./consultas";
import { UsoInvalidoError, executar, type OpcoesExecucao } from "./executor";
import { paraMarkdown } from "./relatorio";
import { lintSinais, provedorDeArquivo, revisaoOpaca, type Fetcher } from "./servicos";
import type { Row } from "./tipos";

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
    const r = this.respostas[chave] ?? VIVO_PADRAO[chave] ?? [];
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
  M3: [{ org: "Cruzeiro EaD", falhas: 4, total: 900, pct: 0.44, falhas_60: 8, total_60: 1800, pct_60: 0.44, base_pct: 0.62 }],
  M4: [
    { org: "Cruzeiro EaD", direction: "in", agora: 480, semana_passada: 500 },
    { org: "Cruzeiro EaD", direction: "out", agora: 520, semana_passada: 500 },
    { org: "Cruzeiro Comercial", direction: "in", agora: 700, semana_passada: 720 },
    { org: "Dna Work", direction: "in", agora: 260, semana_passada: 250 },
  ],
  M5: [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 90, pct_transf: 26, pct_erro: 0, erros: 0, p95_ms: 9000, transf_conferencia: 1, turnos_semana_passada: 95, turnos_60: 180, turnos_semana_passada_60: 190, hora_brt: 10 }],
  M6: [{ cruzados: 0, total: 1200 }],
  M7: [{ org: "Cruzeiro EaD", retidas: 2 }],
  M8: [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 1700, transf_conferencia: 15, reserva_prometeu_equipe: 15, sem_destino: 0, pct_transf: 30 }],
  M9: [{ codigo: "rewrite_timeout", passo: "query_rewrite", n: 10, turnos_total: 1000 }],
  M10: [{ org: "Cruzeiro EaD", turnos_com_bloqueio: 3 }],
  M11: [{ orfas: 4 }],
};

function fetcherFalso(opts: { saude?: { status: number; corpo: string } | Error; revisao?: { status: number; corpo: string } | Error } = {}): Fetcher {
  return async (url) => {
    const r = url.endsWith("/api/health")
      ? (opts.saude ?? { status: 200, corpo: '{"status":"ok"}' })
      : (opts.revisao ?? { status: 200, corpo: JSON.stringify({ revision: revisaoOpaca(SHA_FE) }) });
    if (r instanceof Error) throw r;
    return { status: r.status, text: async () => r.corpo };
  };
}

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

const verificacao = (r: Awaited<ReturnType<typeof executar>>, id: string) => r.verificacoes.find((v) => v.id === id)!;

describe("estados e veredito", () => {
  it("tudo dentro do limiar, janela completa e versões provadas: seguir", async () => {
    const r = await executar(opcoes(new BancoFalso(40)));
    expect(r.veredito).toBe("seguir");
    expect(verificacao(r, "M1").estado).toBe("ok");
    expect(verificacao(r, "M6").estado).toBe("ok");
    expect(verificacao(r, "M7").estado).toBe("nao_aplicavel");
    expect(r.gatilhos_rollback.every((g) => g.situacao === false || g.situacao === "nao_avaliavel")).toBe(true);
  });

  it("valor acima do limiar de atenção mas abaixo do alarme: observar", async () => {
    const b = new BancoFalso(40);
    b.respostas.M3 = [{ org: "Cruzeiro EaD", falhas: 12, total: 900, pct: 1.1, falhas_60: 20, total_60: 1800, pct_60: 1.1, base_pct: 0.62 }];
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

  it("M1 no SAC da Cruzeiro EaD atinge o gatilho G1: voltar", async () => {
    const b = new BancoFalso(40);
    b.respostas.M1 = [{ org: "Cruzeiro EaD", canal_marca: "882c37", bloqueadas: 1 }];
    const r = await executar(opcoes(b));
    expect(verificacao(r, "M1").estado).toBe("alarme");
    expect(r.gatilhos_rollback.find((g) => g.id === "G1")!.situacao).toBe(true);
    expect(r.veredito).toBe("voltar");
    expect(r.motivos[0]).toContain("f4fd2c96");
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
    expect(r.veredito).toBe("voltar");
  });

  it("queda de 60% na entrada em org grande atinge G2 com a janela completa", async () => {
    const b = new BancoFalso(40);
    b.respostas.M4 = [{ org: "Cruzeiro EaD", direction: "in", agora: 200, semana_passada: 500 }];
    const r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G2")!.situacao).toBe(true);
    expect(r.veredito).toBe("voltar");
  });

  it("queda do total de turnos acima de 50% atinge G3; erro acima de 1% também", async () => {
    const b = new BancoFalso(70);
    b.respostas.M5 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 30, pct_transf: 26, pct_erro: 0, erros: 0, p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: 120, turnos_60: 60, turnos_semana_passada_60: 250, hora_brt: 10 }];
    expect((await executar(opcoes(b))).gatilhos_rollback.find((g) => g.id === "G3")!.situacao).toBe(true);
    b.respostas.M5 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 100, pct_transf: 26, pct_erro: 5, erros: 5, p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: 100, turnos_60: 200, turnos_semana_passada_60: 200, hora_brt: 10 }];
    expect((await executar(opcoes(b))).veredito).toBe("voltar");
  });

  it("M5: conferência acima de 5 às 7h BRT é alarme, mas 8 fora dessa faixa (limite 15) não é", async () => {
    const b = new BancoFalso(40);
    const linha = (hora: number) => [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 60, pct_transf: 26, pct_erro: 0, erros: 0, p95_ms: 9000, transf_conferencia: 8, turnos_semana_passada: 60, hora_brt: hora }];
    b.respostas.M5 = linha(7);
    expect(verificacao(await executar(opcoes(b)), "M5").estado).toBe("alarme");
    b.respostas.M5 = linha(11);
    expect(verificacao(await executar(opcoes(b)), "M5").estado).not.toBe("alarme");
  });

  it("G5 só vale com 60 min desde a publicação; antes disso fica pendente e o veredito é observar", async () => {
    const b = new BancoFalso(40);
    b.respostas.M3 = [{ org: "Cruzeiro EaD", falhas: 30, total: 900, pct: 3.3, falhas_60: 60, total_60: 1800, pct_60: 3.3, base_pct: 0.62 }];
    let r = await executar(opcoes(b));
    expect(verificacao(r, "M3").estado).toBe("alarme");
    expect(r.gatilhos_rollback.find((g) => g.id === "G5")!.situacao).toBe("pendente");
    expect(r.veredito).toBe("observar");
    b.minDepois = 65;
    r = await executar(opcoes(b));
    expect(r.gatilhos_rollback.find((g) => g.id === "G5")!.situacao).toBe(true);
    expect(r.veredito).toBe("voltar");
  });

  it("M8 no modo 24h: transferência de 39% no SAC com mais de 1.000 turnos atinge G4, mas outro agente a 39% não", async () => {
    const b = new BancoFalso(1440);
    b.respostas.M8 = [{ org: "Cruzeiro EaD", agente: "98401a", turnos: 1900, transf_conferencia: 0, reserva_prometeu_equipe: 0, sem_destino: 0, pct_transf: 39 }];
    let r = await executar(opcoes(b, { modo: "pos-24h" }));
    expect(verificacao(r, "M8").estado).toBe("ok");
    b.respostas.M8 = [{ org: "Cruzeiro EaD", agente: "149c50", turnos: 1700, transf_conferencia: 12, reserva_prometeu_equipe: 12, sem_destino: 0, pct_transf: 39 }];
    r = await executar(opcoes(b, { modo: "pos-24h" }));
    expect(r.gatilhos_rollback.find((g) => g.id === "G4")!.situacao).toBe(true);
    expect(r.veredito).toBe("voltar");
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

  it("M6 é referência na linha de base e depois de rollback", async () => {
    const b = new BancoFalso(0);
    b.respostas.M6 = [{ cruzados: 40, total: 1200 }];
    const base = await executar(opcoes(b, { modo: "linha-de-base", publicadoEm: null }));
    expect(verificacao(base, "M6").estado).toBe("referencia");
    b.minDepois = 45;
    const rb = await executar(opcoes(b, { modo: "pos-rollback" }));
    expect(verificacao(rb, "M6").estado).toBe("referencia");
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
    expect(aut.detalhe).toContain("parado");
    expect(camp.estado).toBe("nao_verificavel");
    expect(r.veredito).toBe("observar");
  });

  it("fila do webhook com atraso gera atenção; workers sem permissão ficam não verificáveis mas não bloqueiam", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:meta"] = vivo({ atrasados: 7 });
    const r = await executar(opcoes(b, { provedorVersao: soVersao }));
    expect(r.servicos.find((s) => s.servico === "worker-meta-webhook")!.estado).toBe("atencao");
    expect(r.servicos.find((s) => s.servico === "worker-leads" && s.verificacao.startsWith("leitura"))!.estado).toBe("nao_verificavel");
  });

  it("versão dos workers de reinício manual sem prova impede seguir; com declaração conferida libera", async () => {
    const sem = await executar(opcoes(new BancoFalso(40), { provedorVersao: null }));
    expect(sem.veredito).toBe("observar");
    expect(sem.pendencias_manuais.join(" ")).toContain("GIT_SHA");
    const errada = provedorDeArquivo(JSON.stringify({ "worker-campaigns": { sha: "f4fd2c96ef23", fonte: "log de boot" }, "worker-distribution": SHA }));
    const r = await executar(opcoes(new BancoFalso(40), { provedorVersao: errada }));
    expect(r.servicos.find((s) => s.servico === "worker-campaigns" && s.verificacao.startsWith("versão"))!.estado).toBe("alarme");
    expect(r.veredito).toBe("observar");
  });

  it("frontend: a revisão pública precisa bater com o SHA esperado", async () => {
    const r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ revisao: { status: 200, corpo: '{"revision":"d5c70e586e24"}' } }) }));
    expect(r.servicos.find((s) => s.servico === "frontend")!.estado).toBe("alarme");
    expect(revisaoOpaca(SHA_FE)).toBe("3a42cab6f1ff");
  });

  it("API degradada é atenção; API fora do ar é alarme", async () => {
    let r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: { status: 200, corpo: '{"status":"degraded"}' } }) }));
    expect(r.servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("GET"))!.estado).toBe("atencao");
    r = await executar(opcoes(new BancoFalso(40), { fetcher: fetcherFalso({ saude: new Error("ECONNREFUSED") }) }));
    expect(r.servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("GET"))!.estado).toBe("alarme");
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
    expect(md).toContain("## Veredito: SEGUIR");
    expect(md).toContain("Gatilhos objetivos de rollback");
    for (let i = 1; i <= 11; i++) expect(md).toContain(`M${i}`);
    expect(JSON.parse(JSON.stringify(r)).versao_schema).toBe(1);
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

  it("B1: declaração explícita de saúde (com boot depois da publicação) libera; boot anterior à publicação vira alarme", async () => {
    const b = new BancoFalso(40);
    b.respostas["W:distribuicao"] = [{ recente: 0, n_1h: 0, n_24h: 0, ultimo: null }];
    const ok = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", bootEm: "2026-12-15T10:05:00Z" }]))));
    const r = await executar(opcoes(b, { provedorVersao: ok }));
    expect(r.veredito).toBe("seguir");
    expect(r.servicos.find((s) => s.servico === "worker-distribution" && !s.verificacao.startsWith("versão"))!.detalhe).toContain("saúde declarada");
    const velho = provedorDeArquivo(JSON.stringify(Object.fromEntries(TODOS.map((s) => [s, { sha: SHA, fonte: "log de boot", saude: "ok", bootEm: "2026-12-15T09:00:00Z" }]))));
    const r2 = await executar(opcoes(new BancoFalso(40), { provedorVersao: velho }));
    expect(r2.veredito).toBe("observar");
    expect(r2.servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("versão"))!.estado).toBe("alarme");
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
    expect(r.veredito).toBe("voltar");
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
    const ag = (erros: number, turnos: number) => [{ org: "Cruzeiro EaD", agente: "149c50", turnos, pct_transf: 26, pct_erro: Math.round((10000 * erros) / turnos) / 100, erros, p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: turnos, turnos_60: turnos * 2, turnos_semana_passada_60: turnos * 2, hora_brt: 10 }];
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
    const ag = (turnos: number, sp: number, t60: number, sp60: number) => [{ org: "Cruzeiro EaD", agente: "149c50", turnos, pct_transf: 26, pct_erro: 0, erros: 0, p95_ms: 9000, transf_conferencia: 0, turnos_semana_passada: sp, turnos_60: t60, turnos_semana_passada_60: sp60, hora_brt: 10 }];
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
    expect(r.veredito).toBe("voltar");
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
    // Sem alvo informado continua só referência.
    b.respostas.M6 = [{ cruzados: 0, total: 500 }];
    r = await executar(opcoes(b, { modo: "pos-rollback" }));
    expect(verificacao(r, "M6").estado).toBe("referencia");
  });
});
