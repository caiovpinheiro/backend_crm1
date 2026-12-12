import { ErroBanco, garantirLeitura, type Banco } from "./banco";
import { lintSql } from "./consultas";
import { APLICAVEIS, AVALIADORES, GATILHOS, janelaEmMin, pior } from "./regras";
import { AVISO_MODO_ANTIGO, AVISO_SEM_VOLTAR_AUTOMATICO, FRASES_POLITICA, OBSERVACAO_INICIO_PADRAO, fimDaObservacao } from "./politica";
import {
  MARGEM_RELOGIO_MIN_PADRAO,
  TOLERANCIA_BOOT_MIN_PADRAO,
  URL_API_PADRAO,
  URL_FRONTEND_PADRAO,
  itemRelogioIndisponivel,
  lerRelogioDoBanco,
  SERVICO_RELOGIO,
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
  Consulta,
  Estado,
  GatilhoHit,
  GatilhoId,
  GatilhoRollback,
  ItemServico,
  LimitacaoObservabilidade,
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
   * "rollback-por-metrica" (comportamento antigo) só com parâmetro explícito, aparece no relatório e NÃO está autorizado durante os
   * 14 dias de observação.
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
  // Falha na leitura NÃO cai em silêncio para o relógio da máquina: vira item "não verificável" com alarme em destaque (observar), e o
  // tempo decorrido sai marcado como aproximação.
  const leituraRelogio = await lerRelogioDoBanco(o.banco);
  const momentoDb: Date | null = leituraRelogio.ok ? leituraRelogio.data : null;
  const decorridoAproximado = !leituraRelogio.ok && o.publicadoEm !== null;
  const referencia = leituraRelogio.ok ? leituraRelogio.data : agora();
  const toleranciaBootMin = o.toleranciaBootMin ?? TOLERANCIA_BOOT_MIN_PADRAO;
  if (!Number.isFinite(toleranciaBootMin) || toleranciaBootMin < 0 || toleranciaBootMin > 1440) throw new UsoInvalidoError("a tolerância do boot deve ficar entre 0 e 1440 minutos");
  const margemRelogioMin = o.margemRelogioMin ?? MARGEM_RELOGIO_MIN_PADRAO;
  if (!Number.isFinite(margemRelogioMin) || margemRelogioMin < 0 || margemRelogioMin > 60) throw new UsoInvalidoError("a margem do relógio deve ficar entre 0 e 60 minutos");
  if (o.inicioPublicacao && o.publicadoEm && o.inicioPublicacao.getTime() > o.publicadoEm.getTime()) throw new UsoInvalidoError("o início da publicação não pode ser depois do momento da publicação");
  const decorridoMin = o.publicadoEm ? (referencia.getTime() - o.publicadoEm.getTime()) / 60000 : null;
  if (decorridoMin !== null && decorridoMin < 0) {
    throw new UsoInvalidoError(decorridoAproximado ? "o momento da publicação está no futuro pelo relógio da máquina (o relógio do banco está indisponível: relógio do banco indisponível, conferir a conexão de leitura)" : "o momento da publicação está no futuro");
  }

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
  const limitacoes: LimitacaoObservabilidade[] = [];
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
      // Sem o fuso UTC fixado e conferido, a leitura depende de data deslocada: não verificável (nunca ok).
      const fuso = e instanceof ErroBanco && e.tipo === "fuso";
      verificacoes.push({
        ...base,
        janelaParcial: false,
        estado: permissao || fuso ? "nao_verificavel" : "erro",
        resumo: permissao ? "sem permissão de leitura" : fuso ? "fuso UTC da sessão não fixado ou não conferido: leitura que depende de data não verificável" : "a consulta falhou",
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
    limitacoes.push(...(av.limitacoes ?? []));
    verificacoes.push({
      ...base,
      janelaParcial,
      estado: pior(linhas.map((l) => l.estado)),
      resumo: [av.resumo, nota].filter(Boolean).join("; "),
      linhas,
    });
  }

  // Toda verificação em alarme, que falhou ou que não pôde ser lida traz um alarme em destaque que a nomeia e diz o que conferir.
  for (const v of verificacoes) {
    const a = alarmeDeVerificacao(v);
    if (a) v.alarmeDestacado = a;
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

  // 5. Serviços: HTTP, workers, versões (uma leitura só: não há mais nenhum caminho automático de "voltar" que exija confirmação).
  const servicos = await lerServicos(o);
  if (!leituraRelogio.ok) servicos.push(itemRelogioIndisponivel("início da leitura", leituraRelogio, "o tempo decorrido desde a publicação foi APROXIMADO pelo relógio da máquina (não é o relógio do banco)"));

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
  const pendencias = pendenciasManuais(o.modo, servicos, o.alvoMantem407, verificacoes);
  const { veredito, motivos } = decidir(o.modo, verificacoes, gatilhos, servicos, { modoMetricas });
  if (decorridoAproximado) motivos.push(`Tempo decorrido (${Math.round((decorridoMin ?? 0) * 10) / 10} min) APROXIMADO pelo relógio da máquina, porque o relógio do banco não pôde ser lido: janelas e gatilhos que dependem dele valem só como estimativa`);

  return {
    versao_schema: 2,
    modo: o.modo,
    gerado_em: agora().toISOString(),
    momento_db: momentoDb ? momentoDb.toISOString() : null,
    publicado_em: o.publicadoEm ? o.publicadoEm.toISOString() : null,
    decorrido_min: decorridoMin === null ? null : Math.round(decorridoMin * 10) / 10,
    decorrido_aproximado: decorridoAproximado,
    sha_esperado: o.sha,
    sha_frontend_esperado: o.shaFrontend,
    verificacoes,
    servicos,
    gatilhos_rollback: gatilhos,
    politica: { modo_metricas: modoMetricas, voltar_automatico: modoMetricas === "rollback-por-metrica", aviso_voltar: modoMetricas === "rollback-por-metrica" ? AVISO_MODO_ANTIGO : AVISO_SEM_VOLTAR_AUTOMATICO, observacao_inicio: inicio, observacao_fim: fimDaObservacao(inicio), frases: FRASES_POLITICA },
    alarmes_humanos: alarmes,
    alarmes_destacados: [...new Set([...servicos.map((s) => s.alarmeDestacado), ...verificacoes.map((v) => v.alarmeDestacado)].filter((x): x is string => !!x))],
    pendencias_manuais: pendencias,
    ...(limitacoes.length ? { limitacoes_observabilidade: limitacoes } : {}),
    veredito,
    motivos,
  };
}

/**
 * Alarme em destaque de uma verificação (M1 a M11) em alarme, com erro ou não verificável. Atenção, referência e ok não geram alarme.
 * Todo alarme nomeia a verificação e diz o que conferir; no "não verificável" que vem da própria regra (não de uma consulta que falhou)
 * a instrução é a do motivo real: M11 sem linha de base manda gravar/conferir o --baseline; M4 sem amostra manda conferir a entrada da org.
 */
export function alarmeDeVerificacao(v: Verificacao): string | null {
  const nome = `${v.id} (${v.titulo})`;
  const resumo = v.resumo.replace(/\s+/g, " ").slice(0, 300);
  if (v.estado === "erro") return `${nome}: a consulta falhou e não há resultado, então nada se afirma sobre ela; conferir a conexão de leitura (crm_leitura) e o erro de ${v.id} em "Detalhe por verificação", e repetir a verificação`;
  if (v.estado === "nao_verificavel") {
    // Consulta que falhou por permissão ou fuso: o que conferir é a leitura.
    if (v.erro !== undefined) return `${nome} NÃO VERIFICÁVEL: ${resumo}; conferir as permissões e a conexão de leitura (crm_leitura) e o detalhe de ${v.id} neste relatório`;
    const semBase = v.linhas.some((l) => l.estado === "nao_verificavel" && l.detalhes.linha_de_base_valida === false);
    if (semBase) return `${nome} NÃO VERIFICÁVEL: sem linha de base válida de ${v.id} (${resumo}), então não há com o que comparar e o resultado não pode dar "seguir"; conferir o arquivo passado em --baseline (precisa ser do modo linha-de-base e ter ${v.id} medido, não falho) e, se não houver, gravar a linha de base e rodar de novo com --baseline`;
    const orgs = v.linhas.filter((l) => l.estado === "nao_verificavel").map((l) => l.chave);
    if (v.id === "M6" && v.linhas.some((l) => l.estado === "nao_verificavel" && l.detalhes.alvo_informado === false)) return `${nome} NÃO VERIFICÁVEL: depois do rollback sem o alvo informado, M6 não prova que a volta pegou e o resultado não pode dar "seguir"; conferir para qual alvo o rollback voltou e informá-lo (--rollback-mantem-407 sim|nao: f1f7a94a, 65a98635 e 003c4427 mantêm o #407; f4fd2c96 não) e rodar de novo`;
    if (v.id === "M4") return `${nome} NÃO VERIFICÁVEL: entrada de org principal sem amostra para julgar (${orgs.join(", ")}); conferir se essas orgs estão recebendo mensagens agora (webhook da Meta, canal conectado e log da API: a entrada pode ter parado) e repetir com janela maior (--janela-m4, ex.: "2 hours")`;
    return `${nome} NÃO VERIFICÁVEL: ${resumo}; conferir ${orgs.length ? `${orgs.join(", ")} ` : ""}pelo detalhe de ${v.id} neste relatório (a nota da linha diz o que falta) e repetir a verificação`;
  }
  if (v.estado === "alarme") return `${nome} em ALARME: ${resumo}; conferir as linhas em alarme de ${v.id} em "Detalhe por verificação" e decidir com uma pessoa`;
  return null;
}

/** Uma leitura dos serviços. Tudo que depende de data usa o relógio do BANCO lido NESTA leitura (nunca o da máquina). */
async function lerServicos(o: OpcoesExecucao): Promise<ItemServico[]> {
  const servicos: ItemServico[] = [];
  const toleranciaMin = o.toleranciaBootMin ?? TOLERANCIA_BOOT_MIN_PADRAO;
  const limiteBoot = limiteDeBoot(o.publicadoEm, o.inicioPublicacao ?? null, toleranciaMin);
  const leituraRelogio = await lerRelogioDoBanco(o.banco);
  const agoraBanco: Date | null = leituraRelogio.ok ? leituraRelogio.data : null;
  const ctxData = { agoraBanco, margemMin: o.margemRelogioMin ?? MARGEM_RELOGIO_MIN_PADRAO };
  const segundosDesdeLimite = limiteBoot && agoraBanco ? (agoraBanco.getTime() - limiteBoot.getTime()) / 1000 : null;
  const workers = await verificarWorkers(o.banco, { segundosDesdeLimite });
  servicos.push(...(await verificarHttp(o.fetcher, { urlApi: o.urlApi ?? URL_API_PADRAO, urlFrontend: o.urlFrontend ?? URL_FRONTEND_PADRAO, shaFrontend: o.shaFrontend })));
  servicos.push(...workers);
  servicos.push(...(await verificarVersoes(o.provedorVersao, o.sha, limiteBoot, ctxData)));
  const ciclosNaLinhaDeBase = new Set((o.baseline?.servicos ?? []).filter((b) => b.cicloDeclarado).map((b) => b.servico));
  await aplicarDeclaracoesDeSaude(servicos, o.provedorVersao, limiteBoot, ctxData, ciclosNaLinhaDeBase);
  // Sem o relógio do banco desta leitura, nenhuma data de evidência é conferida e a fila da Meta fica sem o limite da publicação:
  // falha de leitura, nunca "seguir" (e nunca o relógio da máquina no lugar, em silêncio).
  if (!leituraRelogio.ok) servicos.push(itemRelogioIndisponivel("leitura dos serviços", leituraRelogio, "sem ele as datas de evidência (boot declarado) não são conferidas e a fila da Meta fica sem o limite da publicação; o relógio da máquina NÃO foi usado no lugar"));
  if (o.modo === "linha-de-base") for (const s of servicos) delete s.bloqueiaSeguir;
  return servicos;
}

export interface CtxDecisao {
  modoMetricas: ModoMetricas;
}

/**
 * Veredito. No modo padrão ("observacao") NÃO existe nenhum caminho automático de "voltar": só "seguir" e "observar", com alarmes em
 * destaque (decisão do dono: sem atribuição inequívoca à publicação, o alarme substitui a recomendação automática de rollback).
 * O único "voltar" que sobra é o modo antigo explícito "rollback-por-metrica" (gatilho G1 a G5 atingido), NÃO autorizado durante os
 * 14 dias de observação.
 */
export function decidir(
  modo: Modo,
  verificacoes: Verificacao[],
  gatilhos: GatilhoRollback[],
  servicos: ItemServico[],
  ctx: CtxDecisao = { modoMetricas: "observacao" },
): { veredito: Veredito; motivos: string[] } {
  const atingidos = gatilhos.filter((g) => g.situacao === true);
  if (modo !== "linha-de-base" && ctx.modoMetricas === "rollback-por-metrica" && atingidos.length) {
    return { veredito: "voltar", motivos: [`MODO ANTIGO (--gatilhos-metricas rollback-por-metrica), NÃO autorizado durante os 14 dias de observação: gatilho por métrica dá "voltar", fora da política de 11/12/2026.`, ...atingidos.map((g) => `Gatilho ${g.id} atingido: ${g.descricao}. ${g.evidencia}. Alvo: ${g.alvo}`)] };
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
      // Saúde ou versão sem prova medida NÃO é ok: impede o SEGUIR. Declaração digitada não libera (vira só anotação no detalhe).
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
        motivos: [...aviso, modo === "linha-de-base" ? "Nenhum alarme, atenção ou pendência. A versão de cada serviço NÃO é avaliada na linha de base." : "Nenhum alarme, atenção, pendência de janela, versão ou saúde sem prova MEDIDA (versão e saúde medidas nos 11 serviços e no frontend)."],
      };
}

function pendenciasManuais(modo: Modo, servicos: ItemServico[], alvoMantem407: boolean | undefined, verificacoes: Verificacao[]): string[] {
  const p: string[] = [];
  const semBase = verificacoes.filter((v) => v.estado === "nao_verificavel" && v.linhas.some((l) => l.detalhes.linha_de_base_valida === false));
  if (modo !== "linha-de-base" && semBase.length) {
    p.push(`Sem linha de base válida de ${semBase.map((v) => v.id).join(", ")}: rodar de novo com --baseline apontando para o relatório do modo linha-de-base gravado ANTES da publicação, com ${semBase.map((v) => v.id).join(", ")} medido (não falho). Sem ele o veredito não passa de OBSERVAR.`);
  }
  const semSaude = servicos.filter((s) => !s.verificacao.startsWith("versão") && s.estado === "nao_verificavel" && s.servico !== SERVICO_RELOGIO);
  if (modo !== "linha-de-base" && semSaude.length) {
    p.push(`Saúde sem medição automática de ${semSaude.length} serviço(s). O que falta medir: ${semSaude.map((s) => `${s.servico}: ${s.faltaMedir ?? "leitura que falhou (ver o alarme em destaque)"}`).join("; ")}. Declaração digitada ("saude": "ok") NÃO libera: vira só anotação no detalhe ("declarado por pessoa: não é prova medida") e o serviço continua não verificável. Enquanto houver serviço sem medição o resultado máximo é OBSERVAR; a medição virá do sinal de vida medido da frente #423 (ainda não ligada). Conferir no painel/log que cada um está de pé continua sendo útil, mas é decisão de uma pessoa, fora do veredito.`);
  }
  const semProva = servicos.filter((s) => s.verificacao.startsWith("versão") && s.estado === "nao_verificavel");
  if (modo !== "linha-de-base" && semProva.length) {
    p.push(`Sem prova de versão de ${semProva.length} serviço(s): ${semProva.map((s) => s.servico).join(", ")}. O que falta medir: a versão executada de cada um (GIT_SHA lido do próprio serviço; frente #423, ainda não ligada). A declaração digitada do "[entrypoint] build: GIT_SHA=..." do log de boot (--declaracoes-versao) NÃO libera: vira só anotação ("declarado por pessoa: não é prova medida") e o item continua não verificável. Reiniciar o contêiner ou aceitar o webhook (HTTP 200) também não prova a atualização da imagem. Enquanto houver serviço sem versão medida o resultado máximo é OBSERVAR.`);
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
    if (alvoMantem407 === undefined) p.push("Alvo do rollback não informado (--rollback-mantem-407 sim|nao): M6 fica NÃO VERIFICÁVEL e NÃO prova que a volta pegou; o veredito não passa de OBSERVAR. Informe o alvo (f1f7a94a, 65a98635 e 003c4427 mantêm o #407; f4fd2c96 não) e rode de novo.");
    else if (alvoMantem407 === false) p.push("Alvo f4fd2c96 (sem o #407): M6 > 0 depois da volta é o sinal automático de que a volta pegou; M6 = 0 com eventos na janela completa vira atenção (a volta pode não ter pegado). Confirmar sempre pelo GIT_SHA do log de boot.");
    p.push("Levantar as mensagens que falharam durante a publicação (M1 e M7, por id de conversa) para reenvio humano, sem duplicar.");
  }
  return p;
}
