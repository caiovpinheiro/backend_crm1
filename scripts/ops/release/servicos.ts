import { createHash } from "node:crypto";

import { ErroBanco, type Banco } from "./banco";
import { lintSql } from "./consultas";
import { pior } from "./regras";
import type { Estado, ItemServico, Row } from "./tipos";

/**
 * Verificação de serviços (somente GET e SELECT). Fonte: servicos_e_workers.md.
 * Workers não têm HTTP; o sinal de vida vem de atividade recente por tabela.
 */

export type Fetcher = (url: string, init?: { signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export const URL_API_PADRAO = "https://api.bwipo.com";
export const URL_FRONTEND_PADRAO = "https://bwipo.com";

/** Alarme destacado quando a API não pôde ser lida (timeout, rede, HTTP sem JSON de saúde): o veredito nunca é "seguir". */
export const ALARME_API_NAO_RESPONDEU = "API não respondeu: verificar agora";

/** Mesmo cálculo de `opaqueRevision` do frontend (scripts/generate-app-revision.mjs). */
export function revisaoOpaca(sha: string): string {
  return createHash("sha256").update(`app-revision:${sha}`).digest("hex").slice(0, 12);
}

async function obter(fetcher: Fetcher, url: string, timeoutMs = 10_000): Promise<{ status: number; corpo: string }> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetcher(url, { signal: ac.signal });
    return { status: r.status, corpo: await r.text() };
  } finally {
    clearTimeout(t);
  }
}

export async function verificarHttp(
  fetcher: Fetcher,
  opts: { urlApi: string; urlFrontend: string; shaFrontend: string | null },
): Promise<ItemServico[]> {
  const itens: ItemServico[] = [];

  // API: /api/health é público; sem token só devolve {"status":"ok"|"degraded"|"draining"} (src/app/api/health/route.ts).
  // LEITURA VÁLIDA: HTTP 200 ou 503 com JSON legível e status reconhecido. "degraded" e "draining" são serviço não saudável
  // (falha técnica, que só vira VOLTAR se a segunda leitura repetir). Qualquer outra coisa (timeout, erro de rede, 502, 504,
  // 503 sem JSON, corpo ilegível, status desconhecido, "ok" com HTTP diferente de 200) é FALHA DE MONITORAMENTO: nunca VOLTAR,
  // nunca SEGUIR (a API não pôde ser lida), e sai o alarme destacado ALARME_API_NAO_RESPONDEU.
  const falhaApi = (detalhe: string): ItemServico => ({ servico: "api", verificacao: "GET /api/health", estado: "nao_verificavel", dominio: "saude", falhaDeLeitura: true, alarmeDestacado: ALARME_API_NAO_RESPONDEU, detalhe: `falha de monitoramento: ${detalhe}` });
  try {
    const r = await obter(fetcher, `${opts.urlApi}/api/health`);
    let status = "";
    try {
      const j = JSON.parse(r.corpo) as { status?: unknown };
      status = typeof j.status === "string" ? j.status : "";
    } catch {
      /* corpo não é JSON */
    }
    const reconhecido = status === "ok" || status === "degraded" || status === "draining";
    if (status === "ok" && r.status === 200) {
      itens.push({ servico: "api", verificacao: "GET /api/health", estado: "ok", dominio: "saude", detalhe: `HTTP ${r.status}, status=${status}` });
    } else if ((status === "degraded" || status === "draining") && (r.status === 200 || r.status === 503)) {
      itens.push({ servico: "api", verificacao: "GET /api/health", estado: "alarme", dominio: "saude", tecnica: true, detalhe: `HTTP ${r.status}, status=${status} (leitura válida de serviço não saudável)` });
    } else {
      itens.push(falhaApi(`HTTP ${r.status}, status=${reconhecido ? `${status} (HTTP inesperado)` : status ? "desconhecido" : "ilegível"}`));
    }
  } catch (e) {
    itens.push(falhaApi(`sem resposta: ${(e as Error).message}`));
  }

  // Frontend: revisão pública comparada com o SHA esperado.
  try {
    const r = await obter(fetcher, `${opts.urlFrontend}/api/app-revision`);
    let revisao = "";
    try {
      revisao = String((JSON.parse(r.corpo) as { revision?: unknown }).revision ?? "");
    } catch {
      /* corpo não é JSON */
    }
    if (r.status !== 200 || !revisao) {
      itens.push({ servico: "frontend", verificacao: "GET /api/app-revision", estado: "nao_verificavel", dominio: "versao", falhaDeLeitura: true, detalhe: `falha de monitoramento: HTTP ${r.status}, revisão ilegível` });
    } else if (!opts.shaFrontend) {
      itens.push({ servico: "frontend", verificacao: "revisão pública", estado: "nao_verificavel", dominio: "versao", detalhe: `revisão ${revisao}; faltou informar o SHA esperado do frontend (--sha-frontend)`, bloqueiaSeguir: true });
    } else {
      const esperada = revisaoOpaca(opts.shaFrontend);
      const confere = revisao === esperada;
      itens.push({
        servico: "frontend",
        verificacao: "revisão pública = SHA esperado",
        estado: confere ? "ok" : "alarme",
        dominio: "versao",
        ...(confere ? {} : { tecnica: true }),
        detalhe: confere ? `revisão ${revisao} confere com o SHA esperado` : `revisão ${revisao}, esperada ${esperada}`,
        bloqueiaSeguir: true,
      });
    }
  } catch (e) {
    itens.push({ servico: "frontend", verificacao: "GET /api/app-revision", estado: "nao_verificavel", dominio: "versao", falhaDeLeitura: true, detalhe: `falha de monitoramento: sem resposta: ${(e as Error).message}` });
  }

  // Sem endpoint público documentado.
  for (const s of ["api-public", "crm-mcp"]) {
    itens.push({ servico: s, verificacao: "endpoint público de saúde", estado: "nao_verificavel", dominio: "saude", semMedicao: true, detalhe: "sem endpoint público documentado em servicos_e_workers.md" });
  }
  return itens;
}

// ---------------------------------------------------------------------------
// Sinal de vida dos workers pelo banco
// ---------------------------------------------------------------------------

export interface SinalWorker {
  worker: string;
  sinal: string;
  /** direto: atividade zero prova parada. indireto: atividade prova vida, ausência não prova parada. */
  tipo: "direto" | "indireto";
  ociosoMin: number;
  sql: string;
  /**
   * Leitura complementar (fila). `tecnica` = PROVA DE FILA PARADA: só ela torna o alarme uma falha técnica de publicação.
   * Zero atividade sozinho nunca é técnico (provedor de IA fora, interruptor geral da IA e 20 min sem eventos da Meta também zeram).
   */
  extra?: (r: Row) => { estado: Estado; detalhe: string; tecnica?: boolean } | null;
}

const ativ = (tabela: string, coluna: string, filtro: string, ociosoMin: number) => `SELECT
  count(*) FILTER (WHERE ${coluna} > now() - interval '${ociosoMin} minutes') AS recente,
  count(*) FILTER (WHERE ${coluna} > now() - interval '1 hour') AS n_1h,
  count(*) AS n_24h,
  max(${coluna}) AS ultimo
FROM ${tabela}
WHERE ${coluna} > now() - interval '24 hours' ${filtro}`;

export const SINAIS_WORKERS: SinalWorker[] = [
  {
    worker: "worker-meta-webhook",
    sinal: "v_meta_status_events.receivedAt (eventos de status da Meta) e fila sem atraso",
    tipo: "direto",
    ociosoMin: 20,
    sql: `SELECT
  count(*) FILTER (WHERE "receivedAt" > now() - interval '20 minutes') AS recente,
  count(*) FILTER (WHERE "receivedAt" > now() - interval '1 hour') AS n_1h,
  count(*) AS n_24h,
  max("receivedAt") AS ultimo,
  count(*) FILTER (WHERE NOT processed AND "receivedAt" < now() - interval '15 minutes') AS atrasados
FROM v_meta_status_events
WHERE "receivedAt" > now() - interval '24 hours'`,
    extra: (r) => {
      const atrasados = Number(r.atrasados ?? 0);
      if (atrasados >= 100) return { estado: "alarme", tecnica: true, detalhe: `${atrasados} eventos sem processar há mais de 15 min: fila parada (PROPOSTO: >= 100)` };
      if (atrasados > 0) return { estado: "atencao", detalhe: `${atrasados} evento(s) sem processar há mais de 15 min (referência: 0 em 7 dias)` };
      return null;
    },
  },
  {
    worker: "worker-whatsapp",
    sinal: "messages direction=out, authorType=bot, com externalId (saída que o consumidor realmente enviou) e sem fila parada",
    tipo: "direto",
    ociosoMin: 20,
    // A linha é criada pelo produtor antes de enfileirar: só o externalId (gravado no envio) prova o consumidor.
    sql: `SELECT
  count(*) FILTER (WHERE "externalId" IS NOT NULL AND "createdAt" > now() - interval '20 minutes') AS recente,
  count(*) FILTER (WHERE "externalId" IS NOT NULL AND "createdAt" > now() - interval '1 hour') AS n_1h,
  count(*) FILTER (WHERE "externalId" IS NOT NULL) AS n_24h,
  max("createdAt") FILTER (WHERE "externalId" IS NOT NULL) AS ultimo,
  count(*) FILTER (WHERE "externalId" IS NULL AND "sendStatus"::text = 'pending' AND "createdAt" < now() - interval '5 minutes' AND "createdAt" > now() - interval '2 hours') AS pendentes_antigas
FROM messages
WHERE "createdAt" > now() - interval '24 hours' AND direction = 'out' AND "authorType" = 'bot'`,
    extra: (r) => {
      const p = Number(r.pendentes_antigas ?? 0);
      // Fila parada = 20 ou mais pendentes antigas E nenhuma saída enviada (externalId) em 20 min. Com saída recente o consumidor
      // está enviando (rajada de campanha, limite de ritmo): alarme para pessoa, não falha técnica.
      if (p >= 20) return { estado: "alarme", tecnica: Number(r.recente ?? 0) === 0, detalhe: `${p} saída(s) pendente(s) há mais de 5 min sem externalId (PROPOSTO: >= 20)${Number(r.recente ?? 0) === 0 ? ": fila parada (nenhuma saída enviada em 20 min)" : ": o consumidor ainda está enviando, não é fila parada"}` };
      if (p > 0) return { estado: "atencao", detalhe: `${p} saída(s) pendente(s) há mais de 5 min sem externalId` };
      return null;
    },
  },
  {
    worker: "worker-automations",
    sinal: "automation_logs.executedAt",
    tipo: "direto",
    ociosoMin: 20,
    sql: ativ("automation_logs", `"executedAt"`, "", 20),
  },
  {
    worker: "worker-campaigns",
    sinal: "messages.createdAt, messageType=template, authorType=bot, direction=out (indireto: também vem de automação)",
    tipo: "indireto",
    ociosoMin: 60,
    sql: ativ("messages", `"createdAt"`, `AND direction = 'out' AND "messageType" = 'template' AND "authorType" = 'bot'`, 60),
  },
  {
    worker: "worker-distribution",
    sinal: "messages.createdAt, messageType=event:distribuicao (indireto)",
    tipo: "indireto",
    ociosoMin: 60,
    sql: ativ("messages", `"createdAt"`, `AND "messageType" = 'event:distribuicao'`, 60),
  },
  {
    worker: "worker-etl",
    sinal: "contacts.createdAt, source começando com CSV (indireto: contato nasce por outros caminhos)",
    tipo: "indireto",
    ociosoMin: 180,
    sql: ativ("contacts", `"createdAt"`, `AND source LIKE 'CSV%'`, 180),
  },
];

/** Workers sem sinal legível (tabelas sem permissão para o papel de leitura). */
export const SEM_SINAL: Array<{ worker: string; tabela: string; sondagem: string }> = [
  { worker: "worker-leads", tabela: "bulk_operations", sondagem: "SELECT 1 AS ok FROM bulk_operations LIMIT 0" },
  { worker: "worker-baileys", tabela: "baileys_auth_keys", sondagem: "SELECT 1 AS ok FROM baileys_auth_keys LIMIT 0" },
];

/** Confere em tempo de execução que os SQLs de sinal passam nas mesmas regras de privacidade. */
export function lintSinais(): string[] {
  return [...SINAIS_WORKERS.map((s) => ({ n: s.worker, sql: s.sql })), ...SEM_SINAL.map((s) => ({ n: s.worker, sql: s.sondagem }))].flatMap(
    ({ n, sql }) => lintSql(sql).map((e) => `${n}: ${e}`),
  );
}

export async function verificarWorkers(banco: Banco): Promise<ItemServico[]> {
  const itens: ItemServico[] = [];
  for (const s of SINAIS_WORKERS) {
    try {
      const [r] = await banco.consultar(s.sql);
      const recente = Number(r?.recente ?? 0);
      const n24 = Number(r?.n_24h ?? 0);
      const detalhes = { recente, n_1h: Number(r?.n_1h ?? 0), n_24h: n24, ultimo: r?.ultimo === null || r?.ultimo === undefined ? null : String(r.ultimo) };
      let estado: Estado;
      let detalhe: string;
      let tecnica = false;
      let semMedicao = false;
      if (recente > 0) {
        estado = "ok";
        detalhe = `vivo${s.tipo === "indireto" ? " (sinal indireto)" : ""}: ${recente} em ${s.ociosoMin} min, ${detalhes.n_1h} em 1 h, último ${detalhes.ultimo}`;
      } else if (s.tipo === "direto") {
        // Zero atividade sozinho é ALARME para pessoa, nunca falha técnica: a causa pode ser provedor de IA fora, IA desligada pelo
        // interruptor geral ou 20 min sem eventos da Meta. Falha técnica só com prova de fila parada (extra abaixo).
        estado = "alarme";
        detalhe = `sem atividade: nenhuma em ${s.ociosoMin} min (${n24} em 24 h); alarme para uma pessoa avaliar (não prova fila parada)`;
      } else {
        estado = "nao_verificavel";
        // Sinal indireto sem atividade é inconclusivo por desenho: não há medição que prove parada, só declaração de pessoa.
        semMedicao = true;
        detalhe = `sem atividade em ${s.ociosoMin} min; sinal indireto não prova parada (${n24} em 24 h)`;
      }
      const extra = s.extra ? s.extra(r ?? {}) : null;
      if (extra) {
        estado = pior([estado, extra.estado]);
        detalhe += `; ${extra.detalhe}`;
        if (extra.tecnica) tecnica = true;
      }
      itens.push({ servico: s.worker, verificacao: s.sinal, estado, detalhe, detalhes, dominio: "sinal_de_vida", ...(tecnica ? { tecnica: true } : {}), ...(semMedicao ? { semMedicao: true } : {}) });
    } catch (e) {
      // Worker com sinal definido: consulta que falha (inclusive por permissão) é falha de leitura, não "sem medição possível".
      itens.push({ ...erroDeConsulta(s.worker, s.sinal, e), dominio: "sinal_de_vida" });
    }
  }
  for (const s of SEM_SINAL) {
    try {
      await banco.consultar(s.sondagem);
      itens.push({ servico: s.worker, verificacao: `leitura de ${s.tabela}`, estado: "nao_verificavel", dominio: "sinal_de_vida", semMedicao: true, detalhe: `a tabela ${s.tabela} passou a ser legível, mas ainda não há sinal de vida definido para este worker` });
    } catch (e) {
      // Worker sem sinal definido: não há medição possível, e a declaração de pessoa pode provar a saúde.
      itens.push({ ...erroDeConsulta(s.worker, `leitura de ${s.tabela}`, e, true), dominio: "sinal_de_vida" });
    }
  }
  return itens;
}

export function erroDeConsulta(servico: string, verificacao: string, e: unknown, semSinalDefinido = false): ItemServico {
  if (e instanceof ErroBanco && e.tipo === "permissao") {
    return { servico, verificacao, estado: "nao_verificavel", ...(semSinalDefinido ? { semMedicao: true } : { falhaDeLeitura: true }), detalhe: "sem permissão de leitura para o papel crm_leitura" };
  }
  return { servico, verificacao, estado: "erro", detalhe: `consulta falhou: ${(e as Error).message}` };
}

// ---------------------------------------------------------------------------
// Declaração de versão por serviço (ponto de extensão)
// ---------------------------------------------------------------------------

export const SERVICOS_DO_BACKEND = [
  "api",
  "api-public",
  "crm-mcp",
  "worker-whatsapp",
  "worker-meta-webhook",
  "worker-automations",
  "worker-leads",
  "worker-etl",
  "worker-baileys",
  "worker-campaigns",
  "worker-distribution",
];

/** Reinício manual no Easypanel: a versão só se confirma pelo log de boot `[entrypoint] build: GIT_SHA=`. */
export const SERVICOS_REINICIO_MANUAL = ["worker-campaigns", "worker-distribution"];

export interface DeclaracaoVersao {
  sha: string;
  fonte: string;
  /** Hora (ISO 8601) do boot que o log mostra. Se vier e for anterior à publicação, a declaração não prova a versão nova. */
  bootEm?: string;
  /**
   * Declaração de saúde: "ok" = o serviço foi visto de pé (ex.: sem reinício em loop) depois do boot. Só vale quando a
   * verificação automática de saúde do serviço é nao_verificavel; nunca troca um alarme medido por ok.
   * "ciclo_de_quedas" = o log mostra reinícios em loop: falha técnica inequívoca (vale sempre, em qualquer estado medido).
   */
  saude?: "ok" | "ciclo_de_quedas";
}

/**
 * Ponto de extensão: a frente de integridade das publicações vai declarar a versão de cada serviço
 * (por exemplo, um endpoint ou uma linha em tabela). Quando existir, implemente um ProvedorVersao
 * que devolva a declaração e passe-o ao executor. Hoje o único provedor embutido lê um arquivo JSON
 * conferido à mão (--declaracoes-versao): { "worker-campaigns": { "sha": "...", "fonte": "log de boot" } }.
 */
export type ProvedorVersao = (servico: string) => Promise<DeclaracaoVersao | null>;

export function provedorDeArquivo(conteudo: string): ProvedorVersao {
  const bruto = JSON.parse(conteudo) as Record<string, string | { sha: string; fonte?: string; bootEm?: string; saude?: string }>;
  return async (servico) => {
    const v = bruto[servico];
    if (!v) return null;
    if (typeof v === "string") return { sha: v, fonte: "arquivo de declaração" };
    return { sha: v.sha, fonte: v.fonte || "arquivo de declaração", ...(v.bootEm ? { bootEm: v.bootEm } : {}), ...(v.saude === "ok" || v.saude === "ciclo_de_quedas" ? { saude: v.saude } : {}) };
  };
}

/**
 * Saúde sem medição possível (semMedicao: api-public, crm-mcp, workers sem sinal definido, sinal indireto sem atividade) só vira
 * ok com declaração explícita de saúde por serviço, marcada como "declarada por pessoa". Sem ela, o veredito não passa de
 * OBSERVAR (a declaração de versão prova a imagem, não que o contêiner ficou de pé). Uma medição (boa, ruim ou que falhou:
 * API sem resposta, frontend ilegível, consulta com erro ou sem permissão em worker com sinal) nunca é trocada por ok. Declaração com boot anterior à publicação vira alarme: o log é da versão antiga.
 */
export async function aplicarDeclaracoesDeSaude(servicos: ItemServico[], provedor: ProvedorVersao | null, publicadoEm: Date | null): Promise<void> {
  if (!provedor) return;
  const jaMarcados = new Set<string>();
  for (const s of servicos) {
    if (s.verificacao.startsWith("versão")) continue;
    const dec = await provedor(s.servico);
    // Ciclo de quedas declarado: falha técnica inequívoca, uma vez por serviço. Vale mesmo que a medição automática diga ok.
    if (dec?.saude === "ciclo_de_quedas" && !jaMarcados.has(s.servico)) {
      jaMarcados.add(s.servico);
      s.estado = "alarme";
      s.dominio = "saude";
      s.tecnica = true;
      s.detalhe = `ciclo de quedas declarado (fonte: ${dec.fonte}); leitura automática: ${s.detalhe}`;
      continue;
    }
    if (s.estado !== "nao_verificavel") continue;
    // A declaração nunca troca uma medição (boa, ruim ou falha de leitura) por ok: só vale para serviço SEM medição possível.
    if (!s.semMedicao) continue;
    if (!dec || dec.saude !== "ok") continue;
    if (publicadoEm && dec.bootEm) {
      const boot = Date.parse(dec.bootEm);
      if (Number.isNaN(boot)) {
        s.detalhe += `; declaração de saúde ignorada: bootEm ilegível`;
        continue;
      }
      if (boot < publicadoEm.getTime()) {
        s.estado = "alarme";
        s.detalhe = `declaração de saúde com boot (${dec.bootEm}) anterior à publicação: o log é da versão antiga`;
        continue;
      }
    }
    s.estado = "ok";
    s.declaradoPorPessoa = true;
    s.detalhe = `saúde declarada por pessoa (fonte: ${dec.fonte}), não medida; medição automática indisponível: ${s.detalhe}`;
  }
}

export async function verificarVersoes(provedor: ProvedorVersao | null, shaEsperado: string, publicadoEm: Date | null = null): Promise<ItemServico[]> {
  const itens: ItemServico[] = [];
  for (const s of SERVICOS_DO_BACKEND) {
    const manual = SERVICOS_REINICIO_MANUAL.includes(s);
    const dec = provedor ? await provedor(s) : null;
    if (!dec) {
      itens.push({
        servico: s,
        verificacao: "versão executada (SHA)",
        estado: "nao_verificavel",
        dominio: "versao",
        bloqueiaSeguir: true,
        detalhe: manual
          ? "sem declaração; reinício manual, a versão só se prova pelo log de boot (GIT_SHA) ou por declaração"
          : "sem declaração; o aceite do webhook (HTTP 200) não prova que o contêiner novo subiu: declarar o GIT_SHA do log de boot",
      });
      continue;
    }
    const confere = dec.sha.length >= 8 && shaEsperado.length >= 8 && (shaEsperado.startsWith(dec.sha) || dec.sha.startsWith(shaEsperado));
    const bootAntigo = !!(publicadoEm && dec.bootEm && Date.parse(dec.bootEm) < publicadoEm.getTime());
    itens.push({
      servico: s,
      verificacao: "versão executada (SHA)",
      estado: confere && !bootAntigo ? "ok" : "alarme",
      dominio: "versao",
      ...(confere && !bootAntigo ? {} : { tecnica: true }),
      bloqueiaSeguir: true,
      detalhe: bootAntigo
        ? `declaração com boot (${dec.bootEm}) anterior à publicação: não prova a versão nova`
        : confere
          ? `declarou ${dec.sha.slice(0, 8)} (fonte: ${dec.fonte})`
          : `declarou ${dec.sha.slice(0, 8)}, esperado ${shaEsperado.slice(0, 8)} (fonte: ${dec.fonte})`,
    });
  }
  return itens;
}
