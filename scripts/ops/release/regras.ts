import type { Avaliacao, CtxRegra, Detalhes, Estado, GatilhoHit, GatilhoId, LimitacaoObservabilidade, Linha, Modo, Row } from "./tipos";

/**
 * Regras de avaliação de M1 a M11. Os limiares do cabeçalho de cada .sql e os daqui
 * precisam andar juntos. Origem: analise_publicacao_conjunta.md, seções 4.3 e 5.
 * Onde a análise não fixou número, o valor está marcado como PROPOSTO.
 */

export const ORGS_PRINCIPAIS = ["Cruzeiro EaD", "Cruzeiro Comercial", "Dna Work"];
export const CANAL_SAC_EAD = "882c37";
/**
 * Agente do SAC da Cruzeiro EaD (marca md5 de 6 caracteres). FATO por eliminação: a análise (seção 3.2)
 * lista os outros 3 agentes da EaD (98401a, 930e28, d44e58) como conferência por regras; sobra o 149c50.
 * A regra de % de transferência (38%) vale só para ele: o 98401a opera normalmente perto de 37%.
 */
export const AGENTE_SAC_EAD = "149c50";
/** PROPOSTO: base mínima de turnos (semana passada) para julgar queda de turnos num agente isolado. */
export const M5_MIN_BASE_AGENTE = 50;
/**
 * PROPOSTO: base mínima (30 min, semana passada) para julgar a queda do total de turnos (todas as orgs).
 * FATO (psql, 7 dias): com base >= 30 a queda > 50% apareceu em 19 de 232 janelas de 30 min (ruído de dia útil);
 * com base >= 100, em 3 de 83.
 */
export const M5_MIN_BASE_TOTAL = 100;
/** PROPOSTO: base mínima na janela de 60 min para confirmar a queda do total (G3). Com a confirmação: 0 de 83 janelas. */
export const M5_MIN_BASE_TOTAL_60 = 200;
/** PROPOSTO: mínimo de turnos com erro para o erro de um agente virar alarme (FATO, 14 dias: com 1 erro, 14 janelas de 30 min disparariam; com 3, 2). */
export const M5_MIN_ERROS_ALARME = 3;
/** PROPOSTO: mínimo de turnos com erro para o erro de um agente acionar o gatilho G3 (rollback). */
export const M5_MIN_ERROS_GATILHO = 5;
/** PROPOSTO: G1 pelo caminho de automação (automation_logs): falhas de passo de envio de WhatsApp. */
export const M2_G1_MIN_ALARME = 5;
export const M2_G1_MIN_GATILHO = 10;
export const M2_G1_FATOR = 5;

/**
 * Códigos de erro do turno (ai_simple_turn_logs.error), lista fechada lida de src/services/ai-v2/turn-error.ts:
 * CODE_RE (linha 14) define os valores possíveis; o valor da coluna nunca é lido nem impresso, só contado por comparação.
 * - previsto: isLimitTurnError (linhas 16-19): "o motor parou de propósito, não houve defeito" (limit_turns, limit_tokens, limit_tools).
 * - ignorado: o motor trata como TURNO IGNORADO (isSkipTurnError, linhas 21-24: engine_* menos engine_no_response), e audit.ts:166,
 *   actions-report.ts:283 e feedback-extract.ts:184 também o pulam. Os códigos fixos são os que engineCode (linhas 118-129) devolve:
 *   IA desligada pelo interruptor geral (engine_ai_disabled), telefone fora da lista de teste, agente inativo etc. NÃO é defeito da
 *   aplicação nem do provedor: fora do alarme (só contado). engine_no_response (o motor terminou sem resposta e sem motivo conhecido)
 *   fica em aplicação. Limite: um engine_* novo, fora desta lista, conta como aplicação até entrar aqui (o lint proíbe LIKE).
 * - provedor: classifyLlmError (linhas 31-38) devolve llm_timeout/llm_error; rewrite_timeout/rewrite_error vêm da mesma
 *   classificação (src/services/ai-v2/llm.ts:513).
 * - aplicação: todos os demais códigos da lista (kb_error, send_failed, handoff_failed, media_failed, turn_resumed, engine_no_response,
 *   tool_error:*) e qualquer valor fora da lista ("outros (aplicação)").
 * Os mesmos valores aparecem em consultas/M05_turnos_da_ia.sql e na calibração; testes comparam lista a lista com este arquivo e com o turn-error.ts.
 */
export const CODIGOS_ERRO_PREVISTO = ["limit_tokens", "limit_turns", "limit_tools"] as const;
export const CODIGOS_ERRO_PROVEDOR = ["llm_timeout", "llm_error", "rewrite_timeout", "rewrite_error"] as const;
export const CODIGOS_ERRO_IGNORADO = ["engine_no_v2_agent", "engine_config_invalid", "engine_agent_inactive", "engine_no_contact", "engine_ai_disabled", "engine_phone_not_allowed", "engine_conversation_not_found"] as const;

export type ClasseCodigoErro = "previsto" | "provedor" | "ignorado" | "aplicacao";

/** Classe de um código de erro do turno (a mesma que o SQL de M5 aplica por listas constantes). */
export function classificarCodigoErro(codigo: string): ClasseCodigoErro {
  if ((CODIGOS_ERRO_PREVISTO as readonly string[]).includes(codigo)) return "previsto";
  if ((CODIGOS_ERRO_PROVEDOR as readonly string[]).includes(codigo)) return "provedor";
  if ((CODIGOS_ERRO_IGNORADO as readonly string[]).includes(codigo)) return "ignorado";
  return "aplicacao";
}

/**
 * PROPOSTO (revisar ao fim dos 14 dias de observação), alarme de falha de envio de ATENDIMENTO (messageType diferente de 'template').
 * FATO (psql, 30 dias, sem template, meia hora, todas as empresas somadas): mediana 0, p90 2, p95 3, p99 7, máximo 39.
 * Piso absoluto de 8 falhas = acima do p99 (7) mesmo somando todas as empresas; a taxa precisa passar 2x a base de 7 dias.
 */
export const M3_ATEND_PISO_FALHAS = 8;
export const M3_ATEND_PISO_FALHAS_ATENCAO = 5;
export const M3_ATEND_MIN_ENVIOS = 20;
export const M3_ATEND_FATOR = 2;
/**
 * PROPOSTO (revisar ao fim dos 14 dias), CAMPANHAS E MODELOS (messageType = 'template'): informativo, alarme só com desvio grande.
 * FATO (30 dias): 96% das falhas de envio são de modelo, com taxa de falha própria de 9,5%; uma meia hora de modelo chegou a 16 gatilhos do G5 antigo.
 * Por isso a linha compara com a base de modelos da própria empresa e só alarma com 3x a base e 50 falhas.
 */
export const M3_CAMP_FATOR = 3;
export const M3_CAMP_PISO_FALHAS = 50;
export const M3_CAMP_MIN_ENVIOS = 100;

export type CategoriaEnvio = "atendimento" | "campanhas_modelos";

/** Julga uma janela de envio de uma categoria contra a base (%). Compartilhada com o modo calibracao. */
export function julgarFalhaEnvio(categoria: CategoriaEnvio, falhas: number, total: number, pct: number | null, basePct: number | null): Estado {
  if (pct === null) return categoria === "atendimento" ? "ok" : "referencia";
  const base = Math.max(basePct ?? 0, 0.1);
  if (categoria === "atendimento") {
    if (falhas >= M3_ATEND_PISO_FALHAS && total >= M3_ATEND_MIN_ENVIOS && pct > M3_ATEND_FATOR * base) return "alarme";
    if (falhas >= M3_ATEND_PISO_FALHAS_ATENCAO && total >= M3_ATEND_MIN_ENVIOS && pct > 1.5 * base) return "atencao";
    return "ok";
  }
  return falhas >= M3_CAMP_PISO_FALHAS && total >= M3_CAMP_MIN_ENVIOS && pct > M3_CAMP_FATOR * base ? "alarme" : "referencia";
}

/** Alvo de rollback de cada gatilho (seção 5 da análise). */
export const GATILHOS: Record<GatilhoId, { descricao: string; alvo: string }> = {
  G1: {
    descricao: "M1 (#405): 10 ou mais envios bloqueados por falta de canal em 30 min em qualquer org, ou qualquer bloqueio no canal do SAC da Cruzeiro EaD; ou, pelo caminho de automação (M2, indicador indireto), 10 ou mais falhas de passo de envio de WhatsApp em 30 min e mais de 5x a base da org",
    alvo:
      "Voltar a f4fd2c96 (ou a 003c4427, que mantém a #404, se só a #405 causar o bloqueio). A correção preferida é completar a credencial do canal; META_ENV_FALLBACK_ORG_IDS=* NÃO é a solução preferida (compromete o isolamento entre orgs) e só com ordem expressa do dono",
  },
  G2: {
    descricao: "M4: entrada caindo mais de 50% na janela (padrão 30 min) numa org com 200 ou mais mensagens de entrada na mesma janela da semana passada, fora de feriado. Sem amostra, G2 fica NÃO AVALIÁVEL (nunca \"não atingido\")",
    alvo: "Voltar a f4fd2c96 (suspeita no #407 ou no webhook)",
  },
  G3: {
    descricao: "M5: erro da IA acima de 1% com 5 ou mais turnos com erro em 30 min num agente, separado em falha do provedor (llm_error e equivalentes) e regressão da aplicação (demais códigos e valores fora da lista; erro previsto como limit_turns e turno ignorado engine_* como IA desligada não contam); ou turnos da IA caindo mais de 50% em 30 min E em 60 min (base de 100 e 200 turnos)",
    alvo: "Voltar a 65a98635 (tira a IA e mantém o envio)",
  },
  G4: {
    descricao: "M8: transferências da conferência acima de 40 por dia, ou transferência acima de 38% num dia com mais de 1.000 turnos (ou 3 indevidas em 10 na amostra humana, manual)",
    alvo: "Voltar a f1f7a94a (tira #410 e #414)",
  },
  G5: {
    descricao: "M3: falha de envio sustentada por 1 h, separada em ATENDIMENTO (messageType diferente de template: 8 ou mais falhas em 30 min e mais de 2x a base) e CAMPANHAS E MODELOS (template: só com desvio grande, mais de 3x a base e 50 falhas)",
    alvo: "Voltar a f4fd2c96",
  },
};

export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

const GRAVIDADE: Record<Estado, number> = {
  nao_aplicavel: 0,
  referencia: 1,
  ok: 2,
  atencao: 3,
  nao_verificavel: 4,
  erro: 5,
  alarme: 6,
};

export function pior(estados: Estado[]): Estado {
  let atual: Estado = "ok";
  let g = -1;
  for (const e of estados) {
    if (GRAVIDADE[e] > g) {
      g = GRAVIDADE[e];
      atual = e;
    }
  }
  return estados.length === 0 ? "ok" : atual;
}

function hit(id: GatilhoId, evidencia: string, exigeMin: number, extra: Pick<GatilhoHit, "rotulo" | "medido" | "base" | "notaAlvo"> = {}): GatilhoHit {
  return { id, evidencia, exigeMin, ...extra };
}

function linha(
  ctx: CtxRegra,
  idConsulta: string,
  chave: string,
  valor: number | null,
  estado: Estado,
  limiar: string,
  detalhes: Detalhes,
  nota?: string,
): Linha {
  return { chave, valor, estado, limiar, base: ctx.baseline(idConsulta, chave), detalhes, ...(nota ? { nota } : {}) };
}

const f = (n: number | null, d = 1) => (n === null ? "n/d" : n.toFixed(d));

/**
 * Nota padronizada de volume insuficiente (decisão do dono de 12/12/2026): baixo volume NÃO gera alarme nem diagnóstico de queda e NÃO
 * muda o estado; só deixa explícito que a verificação não pôde julgar. `n` é o volume que o critério mede (a base da semana passada
 * nas quedas; os envios da janela na falha de envio) e `minimo` o piso para julgar.
 */
export function notaVolumeInsuficiente(objeto: "queda" | "falha de envio", n: number, minimo: number): string {
  return `volume insuficiente para julgar ${objeto}: ${n} na janela, mínimo ${minimo}`;
}

function limitacao(verificacao: string, chave: string, objeto: "queda" | "falha de envio", n: number, minimo: number, base: string): LimitacaoObservabilidade {
  return { verificacao, chave, nota: notaVolumeInsuficiente(objeto, n, minimo), n, minimo, base };
}

// ---------------------------------------------------------------------------
// M1: envio bloqueado por falta de canal (#405)
// ---------------------------------------------------------------------------
export function avaliarM1(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = "esperado 0; alarme se > 0 em EaD/Comercial/Dna Work ou >= 10 em qualquer org";
  const porOrg = new Map<string, number>();
  for (const r of rows) porOrg.set(String(r.org), (porOrg.get(String(r.org)) ?? 0) + (num(r.bloqueadas) ?? 0));
  const gatilhos: GatilhoHit[] = [];
  const linhas = rows.map((r) => {
    const org = String(r.org);
    const marca = r.canal_marca ? String(r.canal_marca) : "sem-canal";
    const n = num(r.bloqueadas) ?? 0;
    const orgTotal = porOrg.get(org) ?? n;
    const estado: Estado = ORGS_PRINCIPAIS.includes(org) || orgTotal >= 10 ? "alarme" : n > 0 ? "atencao" : "ok";
    if (org === "Cruzeiro EaD" && marca === CANAL_SAC_EAD && n > 0) {
      gatilhos.push(hit("G1", `bloqueio no canal ${CANAL_SAC_EAD} da Cruzeiro EaD (SAC): ${n}`, 0, { rotulo: "envio bloqueado no SAC da Cruzeiro EaD", medido: `${n} bloqueio(s) em 30 min`, base: "esperado 0" }));
    }
    return linha(ctx, "M1", `${org}|${marca}`, n, estado, lim, { org, canal_marca: marca, bloqueadas: n });
  });
  for (const [org, n] of porOrg) if (n >= 10) gatilhos.push(hit("G1", `${n} bloqueios em 30 min na org ${org}`, 0, { rotulo: `envio bloqueado em ${org}`, medido: `${n} bloqueio(s) em 30 min`, base: "esperado 0" }));
  const total = [...porOrg.values()].reduce((a, b) => a + b, 0);
  return { linhas, resumo: `${total} envio(s) bloqueado(s)`, gatilhos };
}

// ---------------------------------------------------------------------------
// M2: automações com falha (limiares PROPOSTOS)
// ---------------------------------------------------------------------------
export function avaliarM2(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = "PROPOSTO: atenção > 2x a base e >= 5; alarme > 4x a base e >= 20";
  const linhas = rows.map((r) => {
    const agora = num(r.agora) ?? 0;
    const base = num(r.base_janela) ?? 0;
    const estado: Estado = agora >= 20 && agora > 4 * base ? "alarme" : agora >= 5 && agora > 2 * base ? "atencao" : "ok";
    return linha(ctx, "M2", `${r.org}|${r.status}`, agora, estado, lim, { org: String(r.org), status: String(r.status), agora, base_janela: base });
  });
  // Indicador indireto do #405 no caminho de automação: o bloqueio no_org_channel grava só automation_logs e a auditoria
  // (nada em messages). O motivo da falha vive em automation_logs.message (proibido), então o indicador é a falha de
  // passo de envio de WhatsApp (stepType send_whatsapp*), por org, contra a base de 7 dias.
  const gatilhos: GatilhoHit[] = [];
  const porOrg = new Map<string, { agora: number; base: number }>();
  for (const r of rows) {
    const o = String(r.org);
    const acc = porOrg.get(o) ?? { agora: 0, base: 0 };
    acc.agora += num(r.envio_agora) ?? 0;
    acc.base += num(r.envio_base_janela) ?? 0;
    porOrg.set(o, acc);
  }
  const limG1 = `INDIRETO (não distingue o motivo da falha): alarme com >= ${M2_G1_MIN_ALARME} falhas de passo de envio e > ${M2_G1_FATOR}x a base da org; gatilho G1 com >= ${M2_G1_MIN_GATILHO}. Confirmar pela auditoria outbound/no_org_channel`;
  for (const [org, v] of porOrg) {
    if (v.agora <= 0) continue;
    const base = Math.round(v.base * 10) / 10;
    const desproporcional = v.agora > M2_G1_FATOR * Math.max(v.base, 1);
    const estado: Estado = v.agora >= M2_G1_MIN_ALARME && desproporcional ? "alarme" : "ok";
    if (v.agora >= M2_G1_MIN_GATILHO && desproporcional) {
      gatilhos.push(hit("G1", `${org}: ${v.agora} falha(s) de passo de envio de WhatsApp em automação na janela contra base ${f(base)} (indicador indireto do #405; confirmar pela auditoria no_org_channel)`, 0, { rotulo: `falha de passo de envio em automação (${org})`, medido: `${v.agora} falha(s) em 30 min`, base: `${f(base)} por janela (7 dias)` }));
    }
    linhas.push(linha(ctx, "M2", `${org}|passo_envio`, v.agora, estado, limG1, { org, envio_agora: v.agora, envio_base_janela: base }));
  }
  const total = rows.reduce((a, r) => a + (num(r.agora) ?? 0), 0);
  return { linhas, resumo: `${total} execução(ões) com falha`, gatilhos };
}

// ---------------------------------------------------------------------------
// M3: taxa de falha de envio (gatilho G5), separada em atendimento e campanhas e modelos
// ---------------------------------------------------------------------------
const ROTULO_CATEGORIA: Record<CategoriaEnvio, string> = { atendimento: "atendimento", campanhas_modelos: "campanhas e modelos" };

export function avaliarM3(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = `ATENDIMENTO (messageType diferente de template), PROPOSTO: atenção > 1,5x a base com ${M3_ATEND_PISO_FALHAS_ATENCAO}+ falhas; alarme > ${M3_ATEND_FATOR}x a base com ${M3_ATEND_PISO_FALHAS}+ falhas e ${M3_ATEND_MIN_ENVIOS}+ envios em 30 min. CAMPANHAS E MODELOS (template), informativo: alarme só com > ${M3_CAMP_FATOR}x a base de modelos, ${M3_CAMP_PISO_FALHAS}+ falhas e ${M3_CAMP_MIN_ENVIOS}+ envios. Alarme para avaliação humana (G5) só com a mesma condição sustentada em 60 min`;
  const gatilhos: GatilhoHit[] = [];
  const limitacoes: LimitacaoObservabilidade[] = [];
  const linhas = rows.map((r) => {
    const categoria: CategoriaEnvio = r.categoria === "campanhas_modelos" ? "campanhas_modelos" : "atendimento";
    const falhas = num(r.falhas) ?? 0;
    const total = num(r.total) ?? 0;
    const pct = num(r.pct);
    const basePct = num(r.base_pct);
    const base = Math.max(basePct ?? 0, 0.1);
    const pct60 = num(r.pct_60);
    const f60 = num(r.falhas_60) ?? 0;
    const t60 = num(r.total_60) ?? 0;
    const estado = julgarFalhaEnvio(categoria, falhas, total, pct, basePct);
    // Atendimento com menos envios que o mínimo para julgar a taxa: não julga (estado ok, sem alarme) e deixa a limitação explícita.
    const volumeInsuficiente = categoria === "atendimento" && total > 0 && total < M3_ATEND_MIN_ENVIOS;
    if (volumeInsuficiente) limitacoes.push(limitacao("M3", `${r.org}|${categoria}`, "falha de envio", total, M3_ATEND_MIN_ENVIOS, "envios de atendimento na janela de 30 min"));
    const nota = volumeInsuficiente ? notaVolumeInsuficiente("falha de envio", total, M3_ATEND_MIN_ENVIOS) : categoria === "campanhas_modelos" && estado === "referencia" ? "informativo: comparado com a base de modelos da empresa" : undefined;
    const fator = categoria === "atendimento" ? M3_ATEND_FATOR : M3_CAMP_FATOR;
    const piso = categoria === "atendimento" ? M3_ATEND_PISO_FALHAS : M3_CAMP_PISO_FALHAS;
    // O mínimo de envios do total de 60 min é o da própria categoria (atendimento 20; campanhas e modelos 100).
    const minEnvios = categoria === "atendimento" ? M3_ATEND_MIN_ENVIOS : M3_CAMP_MIN_ENVIOS;
    if (estado === "alarme" && pct60 !== null && t60 >= minEnvios && f60 >= piso && pct60 > fator * base) {
      gatilhos.push(
        hit("G5", `${r.org} (${ROTULO_CATEGORIA[categoria]}): falha ${f(pct60, 2)}% em 60 min contra base ${f(base, 2)}%`, 60, {
          rotulo: `falha de envio: ${ROTULO_CATEGORIA[categoria]} (${r.org})`,
          medido: `${f(pct, 2)}% em 30 min (${falhas} de ${total}); ${f(pct60, 2)}% em 60 min (${f60} de ${t60})`,
          base: `${f(base, 2)}% (7 dias, mesma categoria)`,
        }),
      );
    }
    return linha(ctx, "M3", `${r.org}|${categoria}`, pct, estado, lim, { org: String(r.org), categoria, falhas, total, pct, falhas_60: f60, total_60: t60, pct_60: pct60, base_pct: basePct }, nota);
  });
  const atend = linhas.filter((l) => l.detalhes.categoria === "atendimento");
  const piorLinha = [...atend].sort((a, b) => (b.valor ?? 0) - (a.valor ?? 0))[0];
  const camp = linhas.filter((l) => l.detalhes.categoria === "campanhas_modelos").length;
  return { linhas, resumo: (piorLinha ? `atendimento, maior taxa: ${piorLinha.chave.split("|")[0]} ${f(piorLinha.valor, 2)}%` : "sem envios de atendimento na janela") + (camp ? `; ${camp} linha(s) de campanhas e modelos (informativas)` : ""), gatilhos, ...(limitacoes.length ? { limitacoes } : {}) };
}

// ---------------------------------------------------------------------------
// M4: volume de entrada e saída (gatilho G2)
// ---------------------------------------------------------------------------
export const M4_MIN_AMOSTRA = 200; // PROPOSTO: "org grande"

export function avaliarM4(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = `org grande (>= ${M4_MIN_AMOSTRA} na mesma janela da semana passada): atenção queda >= 25% (proposto); alarme queda > 40%; G2 entrada > 50%. Entrada de org principal sem amostra = NÃO VERIFICÁVEL`;
  const gatilhos: GatilhoHit[] = [];
  const limitacoes: LimitacaoObservabilidade[] = [];
  const BASE_M4 = "mesma janela da semana passada";
  const vistas = new Set<string>();
  const linhas = rows.map((r) => {
    const agora = num(r.agora) ?? 0;
    const sp = num(r.semana_passada) ?? 0;
    const dir = String(r.direction);
    const org = String(r.org);
    vistas.add(`${org}|${dir}`);
    let queda: number | null = null;
    let estado: Estado = "ok";
    let nota: string | undefined;
    if (sp >= M4_MIN_AMOSTRA) {
      queda = (1 - agora / sp) * 100;
      if (queda > 40) estado = "alarme";
      else if (queda >= 25) estado = "atencao";
      if (dir === "in" && queda > 50) gatilhos.push(hit("G2", `${org}: entrada caiu ${f(queda)}% contra a semana passada`, ctx.janelaMin ?? 30, { rotulo: `queda da entrada (${org})`, medido: `queda de ${f(queda)}% (${agora} mensagens)`, base: `${sp} mensagens na mesma janela da semana passada` }));
    } else if (dir === "in" && ORGS_PRINCIPAIS.includes(org)) {
      // A entrada de uma org principal não foi avaliada: não pode parecer "ok" nem deixar G2 como "não atingido".
      estado = "nao_verificavel";
      limitacoes.push(limitacao("M4", `${org}|${dir}`, "queda", sp, M4_MIN_AMOSTRA, BASE_M4));
      nota = `${notaVolumeInsuficiente("queda", sp, M4_MIN_AMOSTRA)}; entrada de org principal NÃO avaliada, G2 não avaliável. Use uma janela maior (--janela-m4, ex.: "2 hours") ou repita depois`;
    } else {
      limitacoes.push(limitacao("M4", `${org}|${dir}`, "queda", sp, M4_MIN_AMOSTRA, BASE_M4));
      nota = `${notaVolumeInsuficiente("queda", sp, M4_MIN_AMOSTRA)}; não avaliado (sem efeito sobre G2)`;
    }
    return linha(ctx, "M4", `${org}|${dir}`, queda === null ? null : Math.round(queda * 10) / 10, estado, lim, { org, direction: dir, agora, semana_passada: sp }, nota);
  });
  // Org principal sem nenhuma linha de entrada (nada agora e nada na semana passada): também não avaliada.
  for (const org of ORGS_PRINCIPAIS) {
    if (!vistas.has(`${org}|in`)) {
      limitacoes.push(limitacao("M4", `${org}|in`, "queda", 0, M4_MIN_AMOSTRA, BASE_M4));
      linhas.push(linha(ctx, "M4", `${org}|in`, null, "nao_verificavel", lim, { org, direction: "in", agora: 0, semana_passada: 0 }, `${notaVolumeInsuficiente("queda", 0, M4_MIN_AMOSTRA)}; sem nenhuma mensagem de entrada na janela nem na da semana passada: G2 não avaliável para esta org`));
    }
  }
  const avaliadas = linhas.filter((l) => l.valor !== null);
  const piorLinha = [...avaliadas].sort((a, b) => (b.valor ?? 0) - (a.valor ?? 0))[0];
  const naoAval = linhas.filter((l) => l.estado === "nao_verificavel").length;
  const resumo = (piorLinha ? `maior queda: ${piorLinha.chave} ${f(piorLinha.valor)}%` : `nenhuma linha com ${M4_MIN_AMOSTRA}+ mensagens na semana passada`) + (naoAval ? `; ${naoAval} entrada(s) de org principal NÃO avaliada(s) (G2 não avaliável)` : "");
  return { linhas, resumo, gatilhos, ...(limitacoes.length ? { limitacoes } : {}) };
}

// ---------------------------------------------------------------------------
// M5: turnos da IA (gatilho G3), erro classificado por CÓDIGO (previsto, provedor, aplicação)
// ---------------------------------------------------------------------------
export type ClasseErro = "provedor" | "aplicacao";
const ROTULO_ERRO: Record<ClasseErro, string> = { provedor: "falha do provedor", aplicacao: "regressão da aplicação" };

/** Julga a taxa de erro de uma classe num agente e janela. Compartilhada com o modo calibracao. */
export function julgarErroIa(erros: number, turnos: number): "alarme" | "atencao" | "ok" {
  if (turnos < 20) return "ok";
  const pct = (100 * erros) / turnos;
  if (pct > 1 && erros >= M5_MIN_ERROS_ALARME) return "alarme";
  if (pct > 0.5 && erros >= 2) return "atencao";
  return "ok";
}

export function avaliarM5(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = `erro da IA por classe, SEM contar o previsto (limit_turns e equivalentes) nem o turno ignorado (engine_ai_disabled e equivalentes): falha do provedor e regressão da aplicação, cada uma > 1% com >= ${M5_MIN_ERROS_ALARME} turnos com erro (atenção: > 0,5% com >= 2); queda do total de turnos > 50% (linha TOTAL, base >= ${M5_MIN_BASE_TOTAL}; atenção > 30%); conferência > 5 em 30 min (6h-9h BRT) ou > 15. Alarme para avaliação humana (G3): erro com >= ${M5_MIN_ERROS_GATILHO} turnos com erro numa classe, ou queda do total > 50% em 30 min E em 60 min`;
  const gatilhos: GatilhoHit[] = [];
  const linhas = rows.map((r) => {
    const turnos = num(r.turnos) ?? 0;
    const sp = num(r.turnos_semana_passada) ?? 0;
    const previstos = num(r.erros_previstos) ?? 0;
    const ignorados = num(r.erros_ignorados) ?? 0;
    const porClasse: Record<ClasseErro, number> = { provedor: num(r.erros_provedor) ?? 0, aplicacao: num(r.erros_aplicacao) ?? 0 };
    const conf = num(r.transf_conferencia) ?? 0;
    const hora = num(r.hora_brt) ?? 12;
    const limConf = hora >= 6 && hora < 9 ? 5 : 15;
    const estados: Estado[] = [];
    const notas: string[] = [];
    const pcts = { provedor: 0, aplicacao: 0 };
    for (const classe of ["provedor", "aplicacao"] as const) {
      const erros = porClasse[classe];
      const pct = turnos > 0 ? Math.round((10000 * erros) / turnos) / 100 : 0;
      pcts[classe] = pct;
      const e = julgarErroIa(erros, turnos);
      if (e === "alarme") {
        estados.push("alarme");
        notas.push(`${ROTULO_ERRO[classe]} ${f(pct, 2)}% (${erros} turno(s))`);
        // Um erro isolado em amostra pequena não vira alarme de decisão: o gatilho pede erro repetido.
        if (erros >= M5_MIN_ERROS_GATILHO) {
          gatilhos.push(
            hit("G3", `${r.org}/${r.agente}: ${ROTULO_ERRO[classe]} ${f(pct, 2)}% (${erros} turnos com erro em ${turnos})`, 30, {
              rotulo: `${ROTULO_ERRO[classe]} (${r.org}/${r.agente})`,
              medido: `${f(pct, 2)}% (${erros} turnos com erro em ${turnos}, 30 min)`,
              base: "referência 0,08% de erro no SAC da EaD (análise); sem base de erro por agente na linha de base",
              ...(classe === "provedor" ? { notaAlvo: "a falha é do provedor do modelo: voltar a publicação provavelmente NÃO resolve (HIPÓTESE; as 2 ocorrências de 7 min da base medida foram anteriores a qualquer publicação)" } : {}),
            }),
          );
        }
      } else if (e === "atencao") estados.push("atencao");
    }
    let queda: number | null = null;
    if (sp >= M5_MIN_BASE_AGENTE) {
      queda = (1 - turnos / sp) * 100;
      // Agente isolado: só atenção (amostra pequena oscila). O gatilho G3 usa a linha TOTAL.
      if (queda > 30) estados.push("atencao");
    }
    if (conf > limConf) {
      estados.push("alarme");
      notas.push(`conferência ${conf} > ${limConf}`);
    } else if (conf > 0.6 * limConf) estados.push("atencao");
    const estado = estados.length ? pior(estados) : "ok";
    return linha(
      ctx,
      "M5",
      `${r.org}|${r.agente}`,
      turnos,
      estado,
      lim,
      { org: String(r.org), agente: String(r.agente), turnos, turnos_semana_passada: sp, pct_transf: num(r.pct_transf), erros_previstos: previstos, erros_ignorados: ignorados, erros_provedor: porClasse.provedor, erros_aplicacao_e_outros: porClasse.aplicacao, pct_erro_provedor: pcts.provedor, pct_erro_aplicacao: pcts.aplicacao, p95_ms: num(r.p95_ms), transf_conferencia: conf, queda_turnos_pct: queda === null ? null : Math.round(queda * 10) / 10 },
      notas.join("; ") || undefined,
    );
  });
  const turnos = linhas.reduce((a, l) => a + (l.valor ?? 0), 0);
  const spTotal = rows.reduce((a, r) => a + (num(r.turnos_semana_passada) ?? 0), 0);
  const turnos60 = rows.reduce((a, r) => a + (num(r.turnos_60) ?? 0), 0);
  const sp60 = rows.reduce((a, r) => a + (num(r.turnos_semana_passada_60) ?? 0), 0);
  const limitacoes: LimitacaoObservabilidade[] = [];
  const BASE_M5 = "mesma janela da semana passada";
  if (spTotal < M5_MIN_BASE_TOTAL) limitacoes.push(limitacao("M5", "TOTAL|todos", "queda", spTotal, M5_MIN_BASE_TOTAL, `${BASE_M5} (30 min, todos os agentes)`));
  if (spTotal >= M5_MIN_BASE_TOTAL) {
    const queda = (1 - turnos / spTotal) * 100;
    const queda60 = sp60 >= M5_MIN_BASE_TOTAL_60 ? (1 - turnos60 / sp60) * 100 : null;
    let estado: Estado = "ok";
    let nota: string | undefined;
    if (queda > 50) {
      estado = "alarme";
      if (queda60 !== null && queda60 > 50) {
        // Confirmada nas duas janelas (30 e 60 min): só então é alarme de decisão. A janela de 60 min inclui o período anterior à publicação, por isso exige 60 min.
        gatilhos.push(
          hit("G3", `total de turnos caiu ${f(queda)}% em 30 min (${turnos} contra ${spTotal}) e ${f(queda60)}% em 60 min (${turnos60} contra ${sp60}) contra a semana passada`, 60, {
            rotulo: "queda do total de turnos da IA",
            medido: `queda de ${f(queda)}% em 30 min (${turnos} turnos) e ${f(queda60)}% em 60 min (${turnos60})`,
            base: `${spTotal} turnos (30 min) e ${sp60} (60 min) na mesma janela da semana passada`,
          }),
        );
      } else {
        if (queda60 === null) limitacoes.push(limitacao("M5", "TOTAL|todos (60 min)", "queda", sp60, M5_MIN_BASE_TOTAL_60, `${BASE_M5} (60 min, todos os agentes)`));
        nota = queda60 === null ? `queda de 30 min sem confirmação: ${notaVolumeInsuficiente("queda", sp60, M5_MIN_BASE_TOTAL_60)} (janela de 60 min; G3 não avaliável por este caminho)` : `queda de 30 min não confirmada na janela de 60 min (${f(queda60)}%): G3 não acionado, repetir a verificação`;
      }
    } else if (queda > 30) estado = "atencao";
    linhas.push(linha(ctx, "M5", "TOTAL|todos", turnos, estado, `queda do total de turnos > 50% = alarme; G3 só com confirmação em 60 min (atenção > 30%); base >= ${M5_MIN_BASE_TOTAL}`, { turnos, turnos_semana_passada: spTotal, queda_turnos_pct: Math.round(queda * 10) / 10, turnos_60: turnos60, turnos_semana_passada_60: sp60, queda_turnos_60_pct: queda60 === null ? null : Math.round(queda60 * 10) / 10 }, nota));
  }
  const notaVolume = spTotal < M5_MIN_BASE_TOTAL ? `; ${notaVolumeInsuficiente("queda", spTotal, M5_MIN_BASE_TOTAL)} (queda do total não julgada)` : "";
  return { linhas, resumo: `${turnos} turno(s) em ${rows.length} agente(s)${notaVolume}`, gatilhos, ...(limitacoes.length ? { limitacoes } : {}) };
}

// ---------------------------------------------------------------------------
// M6: status gravado em outra org (#407)
// ---------------------------------------------------------------------------
export function avaliarM6(rows: Row[], ctx: CtxRegra): Avaliacao {
  const cruzados = num(rows[0]?.cruzados) ?? 0;
  const total = num(rows[0]?.total) ?? 0;
  const rollbackMantem = ctx.modo === "pos-rollback" && ctx.alvoMantem407 === true;
  // Rollback para um alvo SEM o #407 (f4fd2c96): o valor > 0 é o sinal automático de que a volta pegou.
  const voltaSem407 = ctx.modo === "pos-rollback" && ctx.alvoMantem407 === false;
  // Depois do rollback SEM o alvo informado, M6 não tem como provar a volta: não verificável (nunca "referência", que deixaria "seguir").
  const semAlvo = ctx.modo === "pos-rollback" && ctx.alvoMantem407 === undefined;
  const referencia = ctx.modo === "linha-de-base";
  let estado: Estado;
  let nota: string | undefined;
  if (semAlvo) {
    estado = "nao_verificavel";
    nota = `alvo do rollback NÃO informado: ${cruzados} cruzado(s) em ${total} evento(s) não provam que a volta pegou (o valor esperado depende de o alvo manter o #407 ou não); informar o alvo (--rollback-mantem-407 sim|nao) e rodar de novo`;
  } else if (voltaSem407) {
    if (total === 0) {
      estado = "nao_verificavel";
      nota = "nenhum evento de status na janela: não há como confirmar a volta por M6 (conferir o GIT_SHA do log de boot)";
    } else if (cruzados > 0) {
      estado = "ok";
      nota = "cruzados > 0: consistente com a volta para um alvo sem o #407";
    } else {
      estado = "atencao";
      nota = "cruzados = 0 com eventos na janela: o #407 parece ainda ativo, ou seja, a volta pode não ter pegado. Conferir o GIT_SHA do log de boot dos 11 serviços e repetir com a janela completa";
    }
  } else estado = referencia ? "referencia" : cruzados > 0 ? "alarme" : "ok";
  const lim = semAlvo
    ? "depois do rollback sem o alvo informado: NÃO VERIFICÁVEL (informar --rollback-mantem-407 sim|nao e rodar de novo)"
    : voltaSem407
    ? "alvo sem o #407: esperado > 0 (cerca de 100 por hora no horário comercial); 0 com eventos na janela completa = a volta pode não ter pegado (atenção); sem eventos = não verificável"
    : referencia
      ? "referência: antes do #407 o valor > 0 é esperado; NÃO prova a volta"
      : rollbackMantem
        ? "alvo do rollback mantém o #407: esperado 0; > 0 = o filtro não está ativo"
        : "esperado 0; > 0 = o filtro do #407 não está ativo";
  return {
    linhas: [linha(ctx, "M6", "cruzados", cruzados, estado, lim, semAlvo ? { cruzados, total, alvo_informado: false } : { cruzados, total }, nota)],
    resumo: `${cruzados} cruzado(s) em ${total} evento(s)${semAlvo ? "; alvo do rollback não informado" : ""}`,
    gatilhos: [],
  };
}

// ---------------------------------------------------------------------------
// M7: retentativa retida (#404)
// ---------------------------------------------------------------------------
export function avaliarM7(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = "esperado 0 a 5 por dia; atenção > 5 (proposto); alarme > 20";
  const linhas = rows.map((r) => {
    const n = num(r.retidas) ?? 0;
    const estado: Estado = n > 20 ? "alarme" : n > 5 ? "atencao" : "ok";
    return linha(ctx, "M7", String(r.org), n, estado, lim, { org: String(r.org), retidas: n });
  });
  const total = linhas.reduce((a, l) => a + (l.valor ?? 0), 0);
  return { linhas, resumo: `${total} retentativa(s) retida(s)`, gatilhos: [] };
}

// ---------------------------------------------------------------------------
// M8: transferências da conferência (gatilho G4)
// ---------------------------------------------------------------------------
export function avaliarM8(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = `alarme: conferência > 40/dia em qualquer agente, ou transferência > 38% com > 1.000 turnos no SAC da EaD (agente ${AGENTE_SAC_EAD}); atenção (proposto): > 20/dia ou > 33,9% no SAC`;
  const gatilhos: GatilhoHit[] = [];
  const linhas = rows.map((r) => {
    const turnos = num(r.turnos) ?? 0;
    const conf = num(r.transf_conferencia) ?? 0;
    const pct = num(r.pct_transf);
    const sac = r.org === "Cruzeiro EaD" && r.agente === AGENTE_SAC_EAD;
    let estado: Estado = "ok";
    const notas: string[] = [];
    if (conf > 40) {
      estado = "alarme";
      notas.push(`conferência ${conf} > 40/dia`);
    } else if (sac && pct !== null && turnos > 1000 && pct > 38) {
      estado = "alarme";
      notas.push(`transferência do SAC ${f(pct)}% > 38%`);
    } else if (conf > 20 || (sac && pct !== null && turnos > 1000 && pct > 33.9)) estado = "atencao";
    if (estado === "alarme") gatilhos.push(hit("G4", `${r.org}/${r.agente}: ${notas.join("; ")}`, 0, { rotulo: `transferência da conferência (${r.org}/${r.agente})`, medido: `${conf} transferência(s) por conferência no dia; ${f(pct)}% de transferência em ${turnos} turnos`, base: sac ? "limites: 40/dia e 38% com mais de 1.000 turnos (SAC)" : "limite: 40/dia" }));
    return linha(ctx, "M8", `${r.org}|${r.agente}`, conf, estado, lim, { org: String(r.org), agente: String(r.agente), turnos, transf_conferencia: conf, reserva_prometeu_equipe: num(r.reserva_prometeu_equipe), sem_destino: num(r.sem_destino), pct_transf: pct }, notas.join("; ") || undefined);
  });
  const total = linhas.reduce((a, l) => a + (l.valor ?? 0), 0);
  return { linhas, resumo: `${total} transferência(s) por conferência`, gatilhos };
}

// ---------------------------------------------------------------------------
// M9: passos auxiliares degradados (#409)
// ---------------------------------------------------------------------------
export function avaliarM9(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = "rewrite_timeout > 5% dos turnos = alarme (atenção > 2%, proposto); demais códigos informativos";
  const totalTurnos = num(rows[0]?.turnos_total) ?? 0;
  const linhas = rows.map((r) => {
    const n = num(r.n) ?? 0;
    const codigo = String(r.codigo);
    const pct = totalTurnos > 0 ? (100 * n) / totalTurnos : null;
    let estado: Estado = "ok";
    if (codigo === "rewrite_timeout" && pct !== null) estado = pct > 5 ? "alarme" : pct > 2 ? "atencao" : "ok";
    return linha(ctx, "M9", `${codigo}|${r.passo}`, n, estado, lim, { codigo, passo: r.passo === null ? null : String(r.passo), n, turnos_total: totalTurnos, pct: pct === null ? null : Math.round(pct * 100) / 100 });
  });
  const total = linhas.reduce((a, l) => a + (l.valor ?? 0), 0);
  return { linhas, resumo: `${total} passo(s) degradado(s) em ${totalTurnos} turno(s)`, gatilhos: [] };
}

// ---------------------------------------------------------------------------
// M10: eco de dado pessoal bloqueado (#411), informativo
// ---------------------------------------------------------------------------
export function avaliarM10(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = "informativo";
  const linhas = rows.map((r) => linha(ctx, "M10", String(r.org), num(r.turnos_com_bloqueio) ?? 0, "ok", lim, { org: String(r.org), turnos_com_bloqueio: num(r.turnos_com_bloqueio) ?? 0 }));
  const total = linhas.reduce((a, l) => a + (l.valor ?? 0), 0);
  return { linhas, resumo: `${total} turno(s) com bloqueio de eco`, gatilhos: [] };
}

// ---------------------------------------------------------------------------
// M11: conversas órfãs no SAC, contra a linha de base
// ---------------------------------------------------------------------------
/**
 * Verificações cujo único julgamento é a comparação com a LINHA DE BASE gravada (--baseline). Sem linha de base válida elas NÃO podem
 * dar "ok" nem "referência" depois da publicação: ficam "não verificável", com alarme em destaque, e bloqueiam "seguir". As demais
 * (M1 a M10) julgam por limiar absoluto ou pela base que a própria consulta traz (semana passada, 7 dias); um teste de varredura prova
 * que a linha de base gravada não muda o estado de nenhuma delas.
 */
export const DEPENDEM_DA_LINHA_DE_BASE: readonly string[] = ["M11"];

export function avaliarM11(rows: Row[], ctx: CtxRegra): Avaliacao {
  const orfas = num(rows[0]?.orfas) ?? 0;
  const base = ctx.baseline("M11", "Cruzeiro EaD");
  const lim = "alarme > 1,5x a linha de base; atenção > 1,2x (proposto); mínimo de 10 conversas. Sem linha de base válida de M11 (--baseline), depois da publicação: NÃO VERIFICÁVEL";
  let estado: Estado = "ok";
  let nota: string | undefined;
  const detalhes: Detalhes = { orfas };
  if (ctx.modo === "linha-de-base") {
    estado = "referencia";
    nota = "valor gravado como linha de base";
  } else if (base === null) {
    // Sem base não há como julgar: nunca ok (e nunca "só registro"). O alarme em destaque diz o que fazer.
    estado = "nao_verificavel";
    detalhes.linha_de_base_valida = false;
    nota = `sem linha de base válida de M11 (sem --baseline, ou M11 ausente ou falho no arquivo): ${orfas} conversa(s) órfã(s) sem com o que comparar; gravar a linha de base (modo linha-de-base, antes da publicação) e rodar de novo com --baseline`;
  } else {
    const ref = Math.max(base, 10);
    estado = orfas > 1.5 * ref ? "alarme" : orfas > 1.2 * ref ? "atencao" : "ok";
  }
  return { linhas: [linha(ctx, "M11", "Cruzeiro EaD", orfas, estado, lim, detalhes, nota)], resumo: `${orfas} conversa(s) órfã(s)`, gatilhos: [] };
}

export type Avaliador = (rows: Row[], ctx: CtxRegra) => Avaliacao;

export const AVALIADORES: Record<string, Avaliador> = {
  M1: avaliarM1,
  M2: avaliarM2,
  M3: avaliarM3,
  M4: avaliarM4,
  M5: avaliarM5,
  M6: avaliarM6,
  M7: avaliarM7,
  M8: avaliarM8,
  M9: avaliarM9,
  M10: avaliarM10,
  M11: avaliarM11,
};

/** Quais consultas entram em cada modo (seção 4.3: M1-M6 nos 30 min; M7-M11 nas 24 h). */
export const APLICAVEIS: Record<Modo, string[]> = {
  "linha-de-base": ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11"],
  "pos-30min": ["M1", "M2", "M3", "M4", "M5", "M6"],
  "pos-24h": ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11"],
  "pos-rollback": ["M1", "M2", "M3", "M4", "M5", "M6", "M11"],
};

/** Converte "30 minutes" / "24 hours" em minutos. */
export function janelaEmMin(j: string): number | null {
  const m = /^(\d+)\s*(minute|hour|day)s?$/i.exec(j.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2].toLowerCase() === "minute" ? n : m[2].toLowerCase() === "hour" ? n * 60 : n * 1440;
}
