import type { Avaliacao, CtxRegra, Detalhes, Estado, GatilhoHit, GatilhoId, Linha, Modo, Row } from "./tipos";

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
/** PROPOSTO: base mínima para julgar a queda do total de turnos (todas as orgs). */
export const M5_MIN_BASE_TOTAL = 30;

/** Alvo de rollback de cada gatilho (seção 5 da análise). */
export const GATILHOS: Record<GatilhoId, { descricao: string; alvo: string }> = {
  G1: {
    descricao: "M1 (#405): 10 ou mais envios bloqueados por falta de canal em 30 min em qualquer org, ou qualquer bloqueio no canal do SAC da Cruzeiro EaD",
    alvo:
      "Voltar a f4fd2c96. A correção preferida é completar a credencial do canal; META_ENV_FALLBACK_ORG_IDS=* NÃO é a solução preferida (compromete o isolamento entre orgs) e só com ordem expressa do dono",
  },
  G2: {
    descricao: "M4: entrada caindo mais de 50% em 30 min numa org grande, fora de feriado",
    alvo: "Voltar a f4fd2c96 (suspeita no #407 ou no webhook)",
  },
  G3: {
    descricao: "M5: pct_erro acima de 1% por 30 min, ou turnos da IA caindo mais de 50%",
    alvo: "Voltar a 65a98635 (tira a IA e mantém o envio)",
  },
  G4: {
    descricao: "M8: transferências da conferência acima de 40 por dia, ou transferência acima de 38% num dia com mais de 1.000 turnos (ou 3 indevidas em 10 na amostra humana, manual)",
    alvo: "Voltar a f1f7a94a (tira #410 e #414)",
  },
  G5: {
    descricao: "M3: falha de envio acima de 2x a base por 1 h",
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

function hit(id: GatilhoId, evidencia: string, exigeMin: number): GatilhoHit {
  return { id, evidencia, exigeMin };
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
      gatilhos.push(hit("G1", `bloqueio no canal ${CANAL_SAC_EAD} da Cruzeiro EaD (SAC): ${n}`, 0));
    }
    return linha(ctx, "M1", `${org}|${marca}`, n, estado, lim, { org, canal_marca: marca, bloqueadas: n });
  });
  for (const [org, n] of porOrg) if (n >= 10) gatilhos.push(hit("G1", `${n} bloqueios em 30 min na org ${org}`, 0));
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
  const total = linhas.reduce((a, l) => a + (l.valor ?? 0), 0);
  return { linhas, resumo: `${total} execução(ões) com falha`, gatilhos: [] };
}

// ---------------------------------------------------------------------------
// M3: taxa de falha de envio (gatilho G5)
// ---------------------------------------------------------------------------
export function avaliarM3(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = "atenção > 1,5x a base; alarme > 2x a base (>= 5 falhas e 50 envios)";
  const gatilhos: GatilhoHit[] = [];
  const linhas = rows.map((r) => {
    const falhas = num(r.falhas) ?? 0;
    const total = num(r.total) ?? 0;
    const pct = num(r.pct);
    const base = Math.max(num(r.base_pct) ?? 0, 0.1);
    const pct60 = num(r.pct_60);
    let estado: Estado = "ok";
    let nota: string | undefined;
    if (falhas >= 5 && total >= 50 && pct !== null) {
      if (pct > 2 * base) estado = "alarme";
      else if (pct > 1.5 * base) estado = "atencao";
    } else if (total > 0) {
      nota = "amostra pequena";
    }
    const f60 = num(r.falhas_60) ?? 0;
    const t60 = num(r.total_60) ?? 0;
    if (estado === "alarme" && pct60 !== null && t60 >= 100 && f60 >= 10 && pct60 > 2 * base) {
      gatilhos.push(hit("G5", `${r.org}: falha ${f(pct60, 2)}% em 60 min contra base ${f(base, 2)}%`, 60));
    }
    return linha(ctx, "M3", String(r.org), pct, estado, lim, { org: String(r.org), falhas, total, pct, falhas_60: f60, total_60: t60, pct_60: pct60, base_pct: num(r.base_pct) }, nota);
  });
  const piorLinha = [...linhas].sort((a, b) => (b.valor ?? 0) - (a.valor ?? 0))[0];
  return { linhas, resumo: piorLinha ? `maior taxa: ${piorLinha.chave} ${f(piorLinha.valor, 2)}%` : "sem envios na janela", gatilhos };
}

// ---------------------------------------------------------------------------
// M4: volume de entrada e saída (gatilho G2)
// ---------------------------------------------------------------------------
export const M4_MIN_AMOSTRA = 200; // PROPOSTO: "org grande"

export function avaliarM4(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = `org grande (>= ${M4_MIN_AMOSTRA} na semana passada): atenção queda >= 25% (proposto); alarme queda > 40%; G2 entrada > 50%`;
  const gatilhos: GatilhoHit[] = [];
  const linhas = rows.map((r) => {
    const agora = num(r.agora) ?? 0;
    const sp = num(r.semana_passada) ?? 0;
    const dir = String(r.direction);
    let queda: number | null = null;
    let estado: Estado = "ok";
    let nota: string | undefined;
    if (sp >= M4_MIN_AMOSTRA) {
      queda = (1 - agora / sp) * 100;
      if (queda > 40) estado = "alarme";
      else if (queda >= 25) estado = "atencao";
      if (dir === "in" && queda > 50) gatilhos.push(hit("G2", `${r.org}: entrada caiu ${f(queda)}% contra a semana passada`, 30));
    } else {
      nota = "amostra pequena na semana passada; não avaliado";
    }
    return linha(ctx, "M4", `${r.org}|${dir}`, queda === null ? null : Math.round(queda * 10) / 10, estado, lim, { org: String(r.org), direction: dir, agora, semana_passada: sp }, nota);
  });
  const piorLinha = [...linhas].filter((l) => l.valor !== null).sort((a, b) => (b.valor ?? 0) - (a.valor ?? 0))[0];
  if (!piorLinha) {
    // Nenhuma org com amostra: M4 e G2 NÃO foram avaliados. Não pode sair "ok" (vira nao_verificavel e o veredito não passa de OBSERVAR).
    linhas.push(linha(ctx, "M4", "SEM_AMOSTRA", null, "nao_verificavel", lim, {}, `nenhuma org chegou a ${M4_MIN_AMOSTRA} mensagens na mesma janela da semana passada: M4 e G2 não avaliados (use janela maior, ex.: 2 h, ou outro horário)`));
  }
  return { linhas, resumo: piorLinha ? `maior queda: ${piorLinha.chave} ${f(piorLinha.valor)}%` : `não avaliado: nenhuma org com ${M4_MIN_AMOSTRA}+ mensagens na semana passada`, gatilhos };
}

// ---------------------------------------------------------------------------
// M5: turnos da IA (gatilho G3)
// ---------------------------------------------------------------------------
export function avaliarM5(rows: Row[], ctx: CtxRegra): Avaliacao {
  const lim = "erro > 1% (atenção > 0,5%); queda do total de turnos > 50% (linha TOTAL; atenção > 30%); conferência > 5 em 30 min (6h-9h BRT) ou > 15";
  const gatilhos: GatilhoHit[] = [];
  const linhas = rows.map((r) => {
    const turnos = num(r.turnos) ?? 0;
    const sp = num(r.turnos_semana_passada) ?? 0;
    const pctErro = num(r.pct_erro);
    const conf = num(r.transf_conferencia) ?? 0;
    const hora = num(r.hora_brt) ?? 12;
    const limConf = hora >= 6 && hora < 9 ? 5 : 15;
    const estados: Estado[] = [];
    const notas: string[] = [];
    if (turnos >= 20 && pctErro !== null) {
      if (pctErro > 1) {
        estados.push("alarme");
        notas.push(`erro ${f(pctErro, 2)}%`);
        gatilhos.push(hit("G3", `${r.org}/${r.agente}: pct_erro ${f(pctErro, 2)}% em ${turnos} turnos`, 30));
      } else if (pctErro > 0.5) estados.push("atencao");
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
      { org: String(r.org), agente: String(r.agente), turnos, turnos_semana_passada: sp, pct_transf: num(r.pct_transf), pct_erro: pctErro, p95_ms: num(r.p95_ms), transf_conferencia: conf, queda_turnos_pct: queda === null ? null : Math.round(queda * 10) / 10 },
      notas.join("; ") || undefined,
    );
  });
  const turnos = linhas.reduce((a, l) => a + (l.valor ?? 0), 0);
  const spTotal = rows.reduce((a, r) => a + (num(r.turnos_semana_passada) ?? 0), 0);
  if (spTotal >= M5_MIN_BASE_TOTAL) {
    const queda = (1 - turnos / spTotal) * 100;
    let estado: Estado = "ok";
    if (queda > 50) {
      estado = "alarme";
      gatilhos.push(hit("G3", `total de turnos caiu ${f(queda)}% contra a mesma janela da semana passada (${turnos} contra ${spTotal})`, 30));
    } else if (queda > 30) estado = "atencao";
    linhas.push(linha(ctx, "M5", "TOTAL|todos", turnos, estado, `queda do total de turnos > 50% = alarme e G3 (atenção > 30%); base >= ${M5_MIN_BASE_TOTAL}`, { turnos, turnos_semana_passada: spTotal, queda_turnos_pct: Math.round(queda * 10) / 10 }));
  }
  return { linhas, resumo: `${turnos} turno(s) em ${rows.length} agente(s)`, gatilhos };
}

// ---------------------------------------------------------------------------
// M6: status gravado em outra org (#407)
// ---------------------------------------------------------------------------
export function avaliarM6(rows: Row[], ctx: CtxRegra): Avaliacao {
  const cruzados = num(rows[0]?.cruzados) ?? 0;
  const total = num(rows[0]?.total) ?? 0;
  const rollbackMantem = ctx.modo === "pos-rollback" && ctx.alvoMantem407 === true;
  const referencia = ctx.modo === "linha-de-base" || (ctx.modo === "pos-rollback" && !rollbackMantem);
  const estado: Estado = referencia ? "referencia" : cruzados > 0 ? "alarme" : "ok";
  const lim = referencia
    ? "referência: antes do #407 (ou depois do rollback para um alvo sem ele) o valor > 0 é esperado; NÃO prova a volta"
    : rollbackMantem
      ? "alvo do rollback mantém o #407: esperado 0; > 0 = o filtro não está ativo"
      : "esperado 0; > 0 = o filtro do #407 não está ativo";
  return {
    linhas: [linha(ctx, "M6", "cruzados", cruzados, estado, lim, { cruzados, total })],
    resumo: `${cruzados} cruzado(s) em ${total} evento(s)`,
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
    if (estado === "alarme") gatilhos.push(hit("G4", `${r.org}/${r.agente}: ${notas.join("; ")}`, 0));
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
export function avaliarM11(rows: Row[], ctx: CtxRegra): Avaliacao {
  const orfas = num(rows[0]?.orfas) ?? 0;
  const base = ctx.baseline("M11", "Cruzeiro EaD");
  const lim = "alarme > 1,5x a linha de base; atenção > 1,2x (proposto); mínimo de 10 conversas";
  let estado: Estado = "ok";
  let nota: string | undefined;
  if (ctx.modo === "linha-de-base") {
    estado = "referencia";
    nota = "valor gravado como linha de base";
  } else if (base === null) {
    nota = "sem linha de base gravada: só registro, sem julgamento";
  } else {
    const ref = Math.max(base, 10);
    estado = orfas > 1.5 * ref ? "alarme" : orfas > 1.2 * ref ? "atencao" : "ok";
  }
  return { linhas: [linha(ctx, "M11", "Cruzeiro EaD", orfas, estado, lim, { orfas }, nota)], resumo: `${orfas} conversa(s) órfã(s)`, gatilhos: [] };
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
