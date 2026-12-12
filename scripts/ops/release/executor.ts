import { ErroBanco, garantirLeitura, type Banco } from "./banco";
import { lintSql } from "./consultas";
import { APLICAVEIS, AVALIADORES, GATILHOS, janelaEmMin, pior } from "./regras";
import { CONFIRMAR_APOS_S_PADRAO, ESTADOS_DE_MONITORAMENTO, FRASES_POLITICA, OBSERVACAO_INICIO_PADRAO, ROTULO_DOMINIO, fimDaObservacao } from "./politica";
import {
  ALARME_META_COM_API_RUIM,
  MARGEM_RELOGIO_MIN_PADRAO,
  TOLERANCIA_BOOT_MIN_PADRAO,
  URL_API_PADRAO,
  URL_FRONTEND_PADRAO,
  juntarAlarmes,
  limiteDeBoot,
  lintSinais,
  aplicarDeclaracoesDeSaude,
  verificarHttp,
  verificarVersoes,
  verificarWorkers,
  type Fetcher,
  type ProvedorVersao,
} from "./servicos";
import type {
  AlarmeHumano,
  Confirmacao,
  Consulta,
  Estado,
  FalhaTecnicaConfirmacao,
  GatilhoHit,
  GatilhoId,
  GatilhoRollback,
  ItemServico,
  Modo,
  ModoMetricas,
  RelatorioJson,
  Verificacao,
  Veredito,
} from "./tipos";

export interface OpcoesExecucao {
  modo: Modo;
  /** SHA esperado do backend (na linha de base: o SHA em produção; depois: o publicado ou o do rollback). */
  sha: string;
  shaFrontend: string | null;
  /** Momento da publicação (ou do rollback). Obrigatório fora da linha de base. */
  publicadoEm: Date | null;
  baseline: RelatorioJson | null;
  consultas: Consulta[];
  banco: Banco;
  fetcher: Fetcher;
  provedorVersao: ProvedorVersao | null;
  urlApi?: string;
  urlFrontend?: string;
  /** Só no pos-rollback: o alvo da volta mantém o #407 (true) ou não (false). Indefinido = não informado. */
  alvoMantem407?: boolean;
  /** Janela efetiva por consulta. Só M4 aceita ampliação (ex.: "2 hours"), até 24 h. */
  janelas?: Record<string, string>;
  agora?: () => Date;
  /**
   * Gatilhos por métrica (G1 a G5). Padrão "observacao": viram alarme para decisão de uma pessoa e o veredito é "observar".
   * "rollback-por-metrica" (comportamento antigo) só com parâmetro explícito e aparece no relatório.
   */
  modoMetricas?: ModoMetricas;
  /** Data (AAAA-MM-DD) do início da observação de 14 dias. */
  observacaoInicio?: string;
  /**
   * INÍCIO da publicação (ex.: início do workflow). O boot declarado é comparado com ele, menos a tolerância. Sem ele, vale
   * `publicadoEm` (fim do workflow), o que a tolerância compensa.
   */
  inicioPublicacao?: Date | null;
  /** Minutos de tolerância entre o boot declarado e o início da publicação (padrão proposto: 10). */
  toleranciaBootMin?: number;
  /** Margem (minutos) entre uma data de evidência e o "agora" do banco: data além dela é "no futuro" e não prova nada. Padrão proposto: 2. */
  margemRelogioMin?: number;
  /** Segundos entre a primeira e a segunda leitura quando a primeira indicar falha técnica de publicação. */
  confirmarAposS?: number;
  /** Espera entre as leituras (injetável nos testes). */
  esperar?: (ms: number) => Promise<void>;
}

/** M11 é um retrato do momento: não tem janela ligada à publicação. */
const SEM_JANELA = new Set(["M11"]);

/** Origem de cada gatilho: a consulta que o alimenta. */
const ORIGEM_GATILHO: Record<GatilhoId, string> = { G1: "M1", G2: "M4", G3: "M5", G4: "M8", G5: "M3" };

export class UsoInvalidoError extends Error {}

export function indexarBaseline(b: RelatorioJson | null): (id: string, chave: string) => number | null {
  const mapa = new Map<string, number>();
  for (const v of b?.verificacoes ?? []) for (const l of v.linhas) if (l.valor !== null) mapa.set(`${v.id}|${l.chave}`, l.valor);
  return (id, chave) => mapa.get(`${id}|${chave}`) ?? null;
}

export async function executar(o: OpcoesExecucao): Promise<RelatorioJson> {
  const agora = o.agora ?? (() => new Date());
  if (o.modo !== "linha-de-base" && !o.publicadoEm) {
    throw new UsoInvalidoError(`o modo ${o.modo} exige o momento da publicação (--publicado-em)`);
  }

  // 1. Recusa se a conexão não for de leitura e se algum SQL violar as regras.
  await garantirLeitura(o.banco);
  const violacoes = [...o.consultas.flatMap((c) => lintSql(c.sql).map((e) => `${c.id}: ${e}`)), ...lintSinais()];
  if (violacoes.length) throw new UsoInvalidoError(`consultas fora das regras de privacidade/leitura:\n- ${violacoes.join("\n- ")}`);

  // 2. Relógio do banco, para o tempo decorrido.
  let momentoDb: Date | null = null;
  try {
    const [r] = await o.banco.consultar("SELECT now() AS agora");
    momentoDb = r?.agora ? new Date(String(r.agora)) : null;
  } catch {
    momentoDb = null;
  }
  const referencia = momentoDb ?? agora();
  const toleranciaBootMin = o.toleranciaBootMin ?? TOLERANCIA_BOOT_MIN_PADRAO;
  if (!Number.isFinite(toleranciaBootMin) || toleranciaBootMin < 0 || toleranciaBootMin > 1440) throw new UsoInvalidoError("a tolerância do boot deve ficar entre 0 e 1440 minutos");
  const margemRelogioMin = o.margemRelogioMin ?? MARGEM_RELOGIO_MIN_PADRAO;
  if (!Number.isFinite(margemRelogioMin) || margemRelogioMin < 0 || margemRelogioMin > 60) throw new UsoInvalidoError("a margem do relógio deve ficar entre 0 e 60 minutos");
  if (o.inicioPublicacao && o.publicadoEm && o.inicioPublicacao.getTime() > o.publicadoEm.getTime()) throw new UsoInvalidoError("o início da publicação não pode ser depois do momento da publicação");
  const decorridoMin = o.publicadoEm ? (referencia.getTime() - o.publicadoEm.getTime()) / 60000 : null;
  if (decorridoMin !== null && decorridoMin < 0) throw new UsoInvalidoError("o momento da publicação está no futuro");

  const baseline = indexarBaseline(o.baseline);
  const janelasEfetivas = o.janelas ?? {};
  for (const [id, j] of Object.entries(janelasEfetivas)) {
    const min = janelaEmMin(j);
    if (id !== "M4") throw new UsoInvalidoError(`só a janela de M4 pode ser alterada (recebido ${id})`);
    if (min === null || min < 30 || min > 1440) throw new UsoInvalidoError(`janela de ${id} inválida: use "N minutes", "N hours" ou "N days" entre 30 minutos e 24 horas (ex.: "2 hours")`);
  }

  // 3. As 11 consultas.
  const aplicaveis = new Set(APLICAVEIS[o.modo]);
  const verificacoes: Verificacao[] = [];
  const hitsPorConsulta = new Map<string, GatilhoHit[]>();
  for (const c of o.consultas) {
    const janela = janelasEfetivas[c.id] ?? c.janelaPadrao;
    const base = { id: c.id, titulo: c.titulo, correcao: c.correcao, janela, janelaMin: janelaEmMin(janela), limiar: c.limiar, significado: c.significado };
    const ctx = { modo: o.modo, decorridoMin, baseline, alvoMantem407: o.alvoMantem407, janelaMin: base.janelaMin };
    if (!aplicaveis.has(c.id)) {
      verificacoes.push({ ...base, janelaParcial: false, estado: "nao_aplicavel", resumo: `não faz parte do modo ${o.modo}`, linhas: [] });
      continue;
    }
    let rows;
    try {
      rows = await o.banco.consultar(c.sql, { janela });
    } catch (e) {
      const permissao = e instanceof ErroBanco && e.tipo === "permissao";
      verificacoes.push({
        ...base,
        janelaParcial: false,
        estado: permissao ? "nao_verificavel" : "erro",
        resumo: permissao ? "sem permissão de leitura" : "a consulta falhou",
        linhas: [],
        erro: (e as Error).message,
      });
      continue;
    }
    const avaliador = AVALIADORES[c.id];
    if (!avaliador) {
      verificacoes.push({ ...base, janelaParcial: false, estado: "erro", resumo: "sem regra de avaliação para esta consulta", linhas: [], erro: `sem avaliador para ${c.id}` });
      continue;
    }
    const av = avaliador(rows, ctx);
    const janelaParcial = decorridoMin !== null && !SEM_JANELA.has(c.id) && base.janelaMin !== null && decorridoMin < base.janelaMin;
    let linhas = av.linhas;
    let hits = av.gatilhos;
    let nota: string | undefined;
    if (janelaParcial && o.modo === "pos-rollback") {
      // A janela ainda inclui o período anterior ao rollback: alarme vira atenção e o gatilho fica pendente.
      linhas = linhas.map((l) => (l.estado === "alarme" ? { ...l, estado: "atencao" as Estado, nota: [l.nota, "alarme rebaixado: a janela ainda inclui o período anterior ao rollback"].filter(Boolean).join("; ") } : l));
      hits = hits.map((h) => ({ ...h, exigeMin: Number.POSITIVE_INFINITY }));
      nota = "janela parcial (inclui período anterior ao rollback)";
    }
    hitsPorConsulta.set(c.id, hits);
    verificacoes.push({
      ...base,
      janelaParcial,
      estado: pior(linhas.map((l) => l.estado)),
      resumo: [av.resumo, nota].filter(Boolean).join("; "),
      linhas,
    });
  }

  // 4. Gatilhos objetivos de rollback.
  const gatilhos: GatilhoRollback[] = (Object.keys(GATILHOS) as GatilhoId[]).map((id) => {
    const origem = ORIGEM_GATILHO[id];
    const v = verificacoes.find((x) => x.id === origem);
    const meta = GATILHOS[id];
    // G1 também tem o indicador indireto de M2: os acertos vêm de qualquer consulta que emita o gatilho.
    const hits = [...hitsPorConsulta.values()].flat().filter((h) => h.id === id);
    if (!v || v.estado === "nao_aplicavel") {
      return { id, ...meta, situacao: "nao_avaliavel", evidencia: `${origem} não roda neste modo` };
    }
    const validos = hits.filter((h) => decorridoMin === null || decorridoMin >= h.exigeMin);
    if (validos.length) return { id, ...meta, situacao: true, evidencia: validos.map((h) => h.evidencia).join(" | ") };
    if (hits.length) return { id, ...meta, situacao: "pendente", evidencia: `${hits.map((h) => h.evidencia).join(" | ")} (aguardar a janela completa e repetir)` };
    if (v.estado === "erro") return { id, ...meta, situacao: "nao_avaliavel", evidencia: `${origem} sem resultado (${v.resumo})` };
    // Entrada ou amostra não avaliada: o gatilho NÃO está "não atingido", está não avaliável.
    const naoAvaliadas = v.linhas.filter((l) => l.estado === "nao_verificavel");
    if (v.estado === "nao_verificavel" || (id === "G2" && naoAvaliadas.length)) {
      const quais = naoAvaliadas.map((l) => l.chave).join(", ");
      return { id, ...meta, situacao: "nao_avaliavel", evidencia: `${origem} sem resultado completo (${v.resumo})${quais ? `; não avaliado: ${quais}` : ""}` };
    }
    return { id, ...meta, situacao: false, evidencia: "não atingido" };
  });

  // 5. Serviços: HTTP, workers, versões. Se a primeira leitura indicar falha técnica, repete depois do intervalo e confirma.
  let servicos = await lerServicos(o);
  let confirmacao: Confirmacao | null = null;
  const primeira = falhasTecnicas(servicos);
  const intervaloS = o.confirmarAposS ?? CONFIRMAR_APOS_S_PADRAO;
  if (o.modo !== "linha-de-base" && primeira.length) {
    await (o.esperar ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(intervaloS * 1000);
    const segunda = await lerServicos(o);
    confirmacao = confirmar(primeira, segunda, intervaloS);
    servicos = segunda;
  }

  // 6. Alarmes para decisão humana, pendências manuais e veredito.
  const modoMetricas = o.modoMetricas ?? "observacao";
  const inicio = o.observacaoInicio ?? OBSERVACAO_INICIO_PADRAO;
  const alarmes: AlarmeHumano[] = [...hitsPorConsulta.values()].flat().map((h) => ({
    id: h.id,
    rotulo: h.rotulo ?? GATILHOS[h.id].descricao,
    situacao: decorridoMin === null || decorridoMin >= h.exigeMin ? "atingido" : "pendente",
    medido: h.medido ?? h.evidencia,
    base: h.base ?? "n/d",
    alvo: GATILHOS[h.id].alvo,
    ...(h.notaAlvo ? { notaAlvo: h.notaAlvo } : {}),
  }));
  const pendencias = pendenciasManuais(o.modo, servicos, o.alvoMantem407);
  const { veredito, motivos } = decidir(o.modo, verificacoes, gatilhos, servicos, { modoMetricas, confirmacao, alvoAnterior: o.baseline?.sha_esperado ?? null });

  return {
    versao_schema: 2,
    modo: o.modo,
    gerado_em: agora().toISOString(),
    momento_db: momentoDb ? momentoDb.toISOString() : null,
    publicado_em: o.publicadoEm ? o.publicadoEm.toISOString() : null,
    decorrido_min: decorridoMin === null ? null : Math.round(decorridoMin * 10) / 10,
    sha_esperado: o.sha,
    sha_frontend_esperado: o.shaFrontend,
    verificacoes,
    servicos,
    gatilhos_rollback: gatilhos,
    politica: { modo_metricas: modoMetricas, observacao_inicio: inicio, observacao_fim: fimDaObservacao(inicio), frases: FRASES_POLITICA },
    alarmes_humanos: alarmes,
    alarmes_destacados: [...new Set(servicos.map((s) => s.alarmeDestacado).filter((x): x is string => !!x))],
    confirmacao,
    pendencias_manuais: pendencias,
    veredito,
    motivos,
  };
}

/**
 * Uma leitura dos serviços. Tudo que depende de data usa o relógio do BANCO lido NESTA leitura (nunca o da máquina). A leitura dos
 * workers vem antes da HTTP: "a ferramenta alcançou o banco" é um dado da mesma leitura que decide se "degraded" é da aplicação.
 */
async function lerServicos(o: OpcoesExecucao): Promise<ItemServico[]> {
  const servicos: ItemServico[] = [];
  const toleranciaMin = o.toleranciaBootMin ?? TOLERANCIA_BOOT_MIN_PADRAO;
  const limiteBoot = limiteDeBoot(o.publicadoEm, o.inicioPublicacao ?? null, toleranciaMin);
  let agoraBanco: Date | null = null;
  try {
    const [r] = await o.banco.consultar("SELECT now() AS agora");
    const d = r?.agora ? new Date(String(r.agora)) : null;
    agoraBanco = d && !Number.isNaN(d.getTime()) ? d : null;
  } catch {
    agoraBanco = null;
  }
  const ctxData = { agoraBanco, margemMin: o.margemRelogioMin ?? MARGEM_RELOGIO_MIN_PADRAO };
  const segundosDesdeLimite = limiteBoot && agoraBanco ? (agoraBanco.getTime() - limiteBoot.getTime()) / 1000 : null;
  const workers = await verificarWorkers(o.banco, { segundosDesdeLimite });
  // A ferramenta alcançou o banco quando nenhuma consulta de sinal falhou por outro motivo que não permissão (permissão negada é resposta do banco).
  const bancoAlcancado = agoraBanco !== null && !workers.some((w) => w.estado === "erro");
  servicos.push(...(await verificarHttp(o.fetcher, { urlApi: o.urlApi ?? URL_API_PADRAO, urlFrontend: o.urlFrontend ?? URL_FRONTEND_PADRAO, shaFrontend: o.shaFrontend, bancoAlcancado })));
  servicos.push(...workers);
  descontarApiRuimDaFilaMeta(servicos);
  servicos.push(...(await verificarVersoes(o.provedorVersao, o.sha, limiteBoot, ctxData)));
  const ciclosNaLinhaDeBase = new Set((o.baseline?.servicos ?? []).filter((b) => b.cicloDeclarado).map((b) => b.servico));
  await aplicarDeclaracoesDeSaude(servicos, o.provedorVersao, limiteBoot, ctxData, ciclosNaLinhaDeBase);
  if (o.modo === "linha-de-base") for (const s of servicos) delete s.bloqueiaSeguir;
  return servicos;
}

/**
 * Fila da Meta parada com a API NÃO saudável na mesma leitura (degraded, draining, ilegível): Redis ou banco fora derruba as duas
 * coisas, e a ferramenta não consegue separar a causa. Sem atribuição à publicação, a fila vira alarme para pessoa, nunca voltar.
 */
function descontarApiRuimDaFilaMeta(servicos: ItemServico[]): void {
  const api = servicos.find((s) => s.servico === "api" && s.verificacao.startsWith("GET"));
  if (api?.estado === "ok") return;
  for (const s of servicos) {
    if (s.servico !== "worker-meta-webhook" || !s.tecnica) continue;
    delete s.tecnica;
    s.alarmeDestacado = juntarAlarmes(s.alarmeDestacado, ALARME_META_COM_API_RUIM);
    s.detalhe += `; mas a API não está saudável na mesma leitura (${api ? `estado ${api.estado}` : "sem leitura"}): dependência externa pode ser a causa, sem prova de que é da publicação`;
  }
}

const chaveFalha = (servico: string, dominio: string) => `${servico}|${dominio}`;

/** Falhas técnicas inequívocas de publicação de uma leitura (uma por serviço e domínio). */
export function falhasTecnicas(servicos: ItemServico[]): FalhaTecnicaConfirmacao[] {
  const vistas = new Map<string, FalhaTecnicaConfirmacao>();
  for (const s of servicos) {
    if (s.estado === "alarme" && s.tecnica && s.dominio && !vistas.has(chaveFalha(s.servico, s.dominio))) {
      vistas.set(chaveFalha(s.servico, s.dominio), { servico: s.servico, dominio: s.dominio, detalhe: s.detalhe });
    }
  }
  return [...vistas.values()];
}

/**
 * Só confirma a MESMA falha no MESMO serviço (e domínio) na segunda leitura. Segunda leitura com falha de monitoramento,
 * sem a falha, ou com falha só em outro serviço: não confirma (o veredito fica "observar").
 */
export function confirmar(primeira: FalhaTecnicaConfirmacao[], segundaLeitura: ItemServico[], intervaloS: number): Confirmacao {
  const segunda = falhasTecnicas(segundaLeitura);
  const naSegunda = new Set(segunda.map((f) => chaveFalha(f.servico, f.dominio)));
  const confirmadas: FalhaTecnicaConfirmacao[] = [];
  const nao: Confirmacao["nao_confirmadas"] = [];
  for (const f of primeira) {
    if (naSegunda.has(chaveFalha(f.servico, f.dominio))) {
      confirmadas.push(segunda.find((x) => x.servico === f.servico && x.dominio === f.dominio) ?? f);
      continue;
    }
    const item = segundaLeitura.find((s) => s.servico === f.servico && s.dominio === f.dominio);
    const monitoramento = !item || ESTADOS_DE_MONITORAMENTO.includes(item.estado);
    nao.push({ ...f, motivo: monitoramento ? "a segunda leitura falhou por monitoramento (não verificável): não confirma" : "a segunda leitura não repetiu a falha (transitória ou já resolvida)" });
  }
  const primeiras = new Set(primeira.map((f) => chaveFalha(f.servico, f.dominio)));
  for (const f of segunda) {
    if (!primeiras.has(chaveFalha(f.servico, f.dominio))) nao.push({ ...f, motivo: "falha vista só na segunda leitura, em serviço diferente da primeira: não confirma (uma única leitura)" });
  }
  return { intervalo_s: intervaloS, primeira_leitura: primeira, confirmadas, nao_confirmadas: nao };
}

export interface CtxDecisao {
  modoMetricas: ModoMetricas;
  confirmacao: Confirmacao | null;
  /** SHA da publicação anterior (da linha de base), para citar o alvo de uma volta por falha técnica. */
  alvoAnterior?: string | null;
}

/**
 * Veredito. "voltar" só em dois casos:
 * 1. falha técnica inequívoca de publicação, com prova MEDIDA pela ferramenta, CONFIRMADA em duas leituras (mesmo serviço, mesmo
 *    domínio). Nada do arquivo de declarações entra aqui: declaração de pessoa nunca é prova inequívoca;
 * 2. gatilho por métrica atingido, SOMENTE no modo explícito "rollback-por-metrica" (comportamento antigo).
 * No modo padrão ("observacao") os gatilhos por métrica são alarmes para decisão humana e o veredito é "observar".
 */
export function decidir(
  modo: Modo,
  verificacoes: Verificacao[],
  gatilhos: GatilhoRollback[],
  servicos: ItemServico[],
  ctx: CtxDecisao = { modoMetricas: "observacao", confirmacao: null },
): { veredito: Veredito; motivos: string[] } {
  const atingidos = gatilhos.filter((g) => g.situacao === true);
  const confirmadas = ctx.confirmacao?.confirmadas ?? [];
  if (modo !== "linha-de-base" && confirmadas.length) {
    const alvo = ctx.alvoAnterior ? `a versão anterior (SHA ${ctx.alvoAnterior.slice(0, 8)}, da linha de base)` : "a versão anterior (informe --baseline para o relatório citar o SHA)";
    return {
      veredito: "voltar",
      motivos: [
        ...confirmadas.map((f) => `Falha técnica de publicação CONFIRMADA em duas leituras (intervalo de ${ctx.confirmacao?.intervalo_s} s): ${f.servico}, ${ROTULO_DOMINIO[f.dominio]}. ${f.detalhe}. Alvo: ${alvo}`),
      ],
    };
  }
  if (modo !== "linha-de-base" && ctx.modoMetricas === "rollback-por-metrica" && atingidos.length) {
    return { veredito: "voltar", motivos: [`MODO ANTIGO (--gatilhos-metricas rollback-por-metrica): gatilho por métrica dá "voltar", fora da política de 11/12/2026.`, ...atingidos.map((g) => `Gatilho ${g.id} atingido: ${g.descricao}. ${g.evidencia}. Alvo: ${g.alvo}`)] };
  }
  const aviso = modo === "linha-de-base" ? ["Linha de base: o veredito descreve a saúde de antes da publicação e NÃO autoriza publicar."] : [];
  const motivos: string[] = [];
  // Leitura que falhou: alarme destacado em qualquer modo (a API fora do ar nunca pode parecer "seguir").
  for (const a of new Set(servicos.map((s) => s.alarmeDestacado).filter((x): x is string => !!x))) motivos.push(`ALARME: ${a}. ${servicos.filter((s) => s.alarmeDestacado === a).map((s) => s.detalhe).join("; ")}`);
  if (modo === "linha-de-base" && atingidos.length) {
    motivos.push(`Gatilhos já "atingidos" na linha de base (${atingidos.map((g) => g.id).join(", ")}): situação anterior à publicação, investigar antes de publicar`);
  } else if (atingidos.length) {
    motivos.push(`ALARME para decisão de uma pessoa (não é "voltar" neste período de observação): ${atingidos.map((g) => g.id).join(", ")}. Ver a seção "Alarmes para decisão de uma pessoa"`);
  }
  for (const n of ctx.confirmacao?.nao_confirmadas ?? []) {
    motivos.push(`Falha técnica NÃO confirmada, por isso não é "voltar": ${n.servico}, ${ROTULO_DOMINIO[n.dominio]}. ${n.motivo}`);
  }
  for (const v of verificacoes) {
    if (v.estado === "alarme") motivos.push(`${v.id} em alarme: ${v.resumo}`);
    else if (v.estado === "atencao") motivos.push(`${v.id} em atenção: ${v.resumo}`);
    else if (v.estado === "erro") motivos.push(`${v.id} falhou: ${v.erro ?? v.resumo}`);
    else if (v.estado === "nao_verificavel") motivos.push(`${v.id} não verificável: ${v.resumo}`);
    if (v.janelaParcial && v.estado !== "nao_aplicavel") motivos.push(`${v.id}: janela de ${v.janela} ainda não cobre só o período depois da publicação`);
  }
  for (const g of gatilhos) if (g.situacao === "pendente") motivos.push(`Gatilho ${g.id} pendente: ${g.evidencia}`);
  for (const s of servicos) {
    if (s.estado === "alarme") motivos.push(`${s.servico} em alarme: ${s.detalhe}`);
    else if (s.estado === "atencao") motivos.push(`${s.servico} em atenção: ${s.detalhe}`);
    else if (s.estado === "erro") motivos.push(`${s.servico}: ${s.detalhe}`);
    else if (s.estado === "nao_verificavel" && (modo !== "linha-de-base" || s.falhaDeLeitura)) {
      // Saúde ou versão sem prova NÃO é ok: impede o SEGUIR até haver medição ou declaração explícita (saude: "ok").
      motivos.push(`${s.servico}: ${s.verificacao.startsWith("versão") ? "sem prova de versão" : "saúde não verificada"}: ${s.detalhe}`);
    }
  }
  for (const g of gatilhos) {
    const origem = verificacoes.find((v) => v.id === ORIGEM_GATILHO[g.id]);
    if (g.situacao === "nao_avaliavel" && modo !== "linha-de-base" && origem && origem.estado !== "nao_aplicavel") motivos.push(`Gatilho ${g.id} não avaliável: ${g.evidencia}`);
  }
  return motivos.length
    ? { veredito: "observar", motivos: [...aviso, ...motivos] }
    : {
        veredito: "seguir",
        motivos: [...aviso, modo === "linha-de-base" ? "Nenhum alarme, atenção ou pendência. A versão de cada serviço NÃO é avaliada na linha de base." : "Nenhum alarme, atenção, pendência de janela ou versão sem prova (os 11 serviços declararam e conferiram a versão)."],
      };
}

function pendenciasManuais(modo: Modo, servicos: ItemServico[], alvoMantem407?: boolean): string[] {
  const p: string[] = [];
  const semSaude = servicos.filter((s) => !s.verificacao.startsWith("versão") && s.estado === "nao_verificavel");
  if (modo !== "linha-de-base" && semSaude.length) {
    p.push(`Saúde sem medição automática de ${semSaude.length} serviço(s): ${semSaude.map((s) => s.servico).join(", ")}. Conferir no painel/log que cada um está de pé depois do boot (sem reinício em loop) e declarar \`"saude": "ok"\` com \`"bootEm"\` no arquivo de declarações. Sem a declaração o veredito não passa de OBSERVAR.`);
  }
  const semProva = servicos.filter((s) => s.verificacao.startsWith("versão") && s.estado === "nao_verificavel");
  if (modo !== "linha-de-base" && semProva.length) {
    p.push(`Sem prova de versão de ${semProva.length} serviço(s): ${semProva.map((s) => s.servico).join(", ")}. Conferir o "[entrypoint] build: GIT_SHA=..." do log de boot de cada um e registrar no arquivo de declarações (--declaracoes-versao). Reiniciar o contêiner ou aceitar o webhook (HTTP 200) não prova a atualização da imagem; sem a prova o veredito não passa de OBSERVAR.`);
  }
  if (modo !== "linha-de-base") {
    p.push("Limite conhecido de M1/G1: o bloqueio de automação por no_org_channel grava só automation_logs e a auditoria (nada em messages), e a falha de campanha fica em campaign_recipients, que crm_leitura não lê. O caminho de automação tem indicador INDIRETO em M2 (falha de passo de envio de WhatsApp por org, contra a base; não distingue o motivo). Complemento (dono): auditoria outbound/no_org_channel e falha de campanhas pelo painel, em especial o canal de mensagens interativas automáticas da Dna Work.");
  }
  if (modo === "pos-24h") {
    p.push("Amostra humana (manual): abrir 10 conversas por id entre os turnos com handoffCause=verification e 10 com corte na conferência; 3 ou mais transferências indevidas em 10 é gatilho G4.");
    p.push("Recuperação de mensagens que falharam na janela: seguir o procedimento do runbook (levantar por id de conversa, conferir duplicidade, reenvio humano).");
  }
  if (modo === "pos-rollback") {
    p.push("Depois do rollback, reiniciar worker-campaigns e worker-distribution à mão e conferir o GIT_SHA do log de boot de cada um (e dos outros 9 serviços: o webhook aceito não prova a troca).");
    if (alvoMantem407 === undefined) p.push("Alvo do rollback não informado (--rollback-mantem-407 sim|nao): M6 fica só como referência e NÃO prova que a volta pegou. Informe o alvo (f1f7a94a, 65a98635 e 003c4427 mantêm o #407; f4fd2c96 não).");
    else if (alvoMantem407 === false) p.push("Alvo f4fd2c96 (sem o #407): M6 > 0 depois da volta é o sinal automático de que a volta pegou; M6 = 0 com eventos na janela completa vira atenção (a volta pode não ter pegado). Confirmar sempre pelo GIT_SHA do log de boot.");
    p.push("Levantar as mensagens que falharam durante a publicação (M1 e M7, por id de conversa) para reenvio humano, sem duplicar.");
  }
  return p;
}
