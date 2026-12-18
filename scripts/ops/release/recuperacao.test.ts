import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ConexaoNaoELeituraError, PsqlBanco, type Banco, type IdentidadeBanco } from "./banco";
import {
  CLASSES,
  CLASSES_AMBIGUAS,
  UsoInvalidoRecuperacaoError,
  casoClasseSql,
  classeDe,
  conferir,
  conferirParaMarkdown,
  decidir,
  lerIds,
  lintRecuperacao,
  listaParaCsv,
  listaParaMarkdown,
  listar,
  politicaDe,
  reconferir,
  reconferirParaMarkdown,
  sqlConferir,
  sqlListar,
  sqlReconferir,
  todasAsConsultas,
  validarIds,
  validarJanela,
  veredito,
  type Classe,
  type LinhaBruta,
} from "./recuperacao";
import type { Row } from "./tipos";

const IDENTIDADE_OK: IdentidadeBanco = { usuario: "claude_leitura", somenteLeitura: "on", superusuario: false, permissoesDeEscrita: 0 };
const INI = "2026-12-15 09:55";
const FIM = "2026-12-15 11:00";

/** Linha do banco simulada, sem nenhum impedimento. Vale para qualquer classe. */
function linha(classe: Classe, extra: Partial<LinhaBruta> = {}): LinhaBruta {
  return {
    classe,
    org: "Cruzeiro Comercial",
    conversation_id: "conv_aaaaaa",
    message_id: `msg_${classe.slice(0, 2)}_${Math.abs(hash(JSON.stringify(extra)))}`,
    criada_utc: "2026-12-15T10:10:00",
    autor: "human",
    tipo: "text",
    e_template: false,
    idade_min: 30,
    cliente_escreveu_depois: false,
    saida_parecida_depois: false,
    evento_atendimento_depois: false,
    conversa_encerrada: false,
    humano_ativo: false,
    janela_24h_aberta: true,
    sinal_optout: false,
    status_orfao_no_canal: classe.startsWith("C3") ? false : null,
    mensagem_ja_saiu: false,
    ...extra,
  };
}
function hash(s: string): number {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return h;
}

const comoRow = (l: LinhaBruta): Row => ({ ...l });

class BancoFalso implements Banco {
  consultasFeitas: string[] = [];
  lista: Row[] = [];
  conferencia: Row[] = [];
  resumo: Record<string, Row[] | Error> = {};
  constructor(public id: IdentidadeBanco = IDENTIDADE_OK) {}
  async identidade() {
    return this.id;
  }
  async consultar(sql: string): Promise<Row[]> {
    this.consultasFeitas.push(sql);
    if (/SELECT now\(\)/.test(sql)) return [{ agora: "2026-12-15T11:05:00Z" }];
    if (sql.includes("-- id: LISTA")) return this.lista;
    if (sql.includes("-- id: CONFERIR")) return this.conferencia;
    const m = /^-- id: (Q\d)/m.exec(sql);
    if (m) {
      const r = this.resumo[m[1]] ?? [];
      if (r instanceof Error) throw r;
      return r;
    }
    throw new Error(`consulta inesperada: ${sql.slice(0, 40)}`);
  }
}

describe("classificação das falhas (prefixos de sendError)", () => {
  const casos: Array<[Classe, { sendStatus: string; sendError: string | null; externalId: string | null }]> = [
    ["C1_no_org_channel", { sendStatus: "failed", sendError: "no_org_channel: sem canal com credencial", externalId: null }],
    ["C2_fila_indisponivel", { sendStatus: "failed", sendError: "Fila de envio indisponível (Redis)", externalId: null }],
    ["C3_pendente_sem_desfecho", { sendStatus: "pending", sendError: null, externalId: null }],
    ["C3_job_travado", { sendStatus: "failed", sendError: "job stalled more than allowable limit", externalId: null }],
    ["C4_ambiguo_trava", { sendStatus: "failed", sendError: "Retida pela trava de envio: o envio anterior desta mesma mensagem não teve confirmação da Meta", externalId: null }],
    ["C4_ambiguo_timeout", { sendStatus: "failed", sendError: "Tempo limite ao comunicar com a Meta", externalId: null }],
    ["C4_ambiguo_transitorio", { sendStatus: "failed", sendError: "Erro da Meta (code 131000, subcode 1)", externalId: null }],
    ["C4_ambiguo_transitorio", { sendStatus: "failed", sendError: "Erro da Meta (code 2)", externalId: null }],
    ["C5_trava_atuou", { sendStatus: "failed", sendError: "Retida pela trava de envio: mensagem idêntica enviada há pouco", externalId: null }],
    ["C6_freio", { sendStatus: "failed", sendError: "Não enviada: ficou retida pelo kill switch", externalId: null }],
    ["C7_meta_aceitou_e_recusou", { sendStatus: "failed", sendError: "Erro da Meta (code 131049)", externalId: "wamid.X" }],
    ["C7_meta_definitivo", { sendStatus: "failed", sendError: "Erro da Meta (code 131049, subcode 0)", externalId: null }],
    ["C7_meta_definitivo", { sendStatus: "failed", sendError: "Erro da Meta (code 131026)", externalId: null }],
    ["C10_outros", { sendStatus: "failed", sendError: "algo inesperado sem código", externalId: null }],
    ["C10_outros", { sendStatus: "failed", sendError: null, externalId: null }],
  ];
  it.each(casos)("%s", (classe, m) => {
    expect(classeDe(m)).toBe(classe);
  });

  it("código transitório só vale com terminador (131000 não é 1310009)", () => {
    expect(classeDe({ sendStatus: "failed", sendError: "Erro (code 1310009)", externalId: null })).toBe("C7_meta_definitivo");
  });

  it("cobre todas as classes e o SQL é gerado da mesma tabela", () => {
    const vistas = new Set(casos.map(([c]) => c));
    for (const c of CLASSES) expect(vistas.has(c), c).toBe(true);
    const sql = casoClasseSql("m");
    for (const c of CLASSES) expect(sql).toContain(`'${c}'`);
    expect(sql).toContain(`LIKE 'no_org_channel%'`);
    expect(sql).toContain(`LIKE 'Fila de envio indisponível%'`);
    expect(sql).toContain(`LIKE '%(code 133004)%'`);
  });
});

describe("decisão sugerida por classe (dados simulados)", () => {
  it("C1 e C2 sem impedimento: CANDIDATO", () => {
    for (const c of ["C1_no_org_channel", "C2_fila_indisponivel"] as const) {
      const d = decidir(linha(c));
      expect(d.decisao).toBe("CANDIDATO");
      expect(d.forma).toBe("texto");
    }
  });

  it("N3: só a última tentativa falha da mesma mensagem pode ser candidata; as anteriores não", () => {
    const antigas = [1, 2].map((i) => decidir(linha("C1_no_org_channel", { message_id: `msg_t_00000${i}`, tentativa_mais_nova_na_conversa: true })));
    const ultima = decidir(linha("C1_no_org_channel", { message_id: "msg_t_000003", tentativa_mais_nova_na_conversa: false }));
    expect(antigas.map((d) => d.decisao)).toEqual(["NAO_REENVIAR", "NAO_REENVIAR"]);
    expect(antigas[0].motivos).toContain("TENTATIVA_MAIS_NOVA_NA_CONVERSA");
    expect(ultima.decisao).toBe("CANDIDATO");
    const todas = [...antigas, ultima];
    expect(todas.filter((d) => d.decisao === "CANDIDATO")).toHaveLength(1);
  });

  it("N3: conversa já atendida por saída aceita de OUTRO tipo ou autor não é candidata", () => {
    const d = decidir(linha("C1_no_org_channel", { saida_parecida_depois: false, saida_qualquer_depois: true }));
    expect(d.decisao).toBe("NAO_REENVIAR");
    expect(d.motivos).toContain("CONVERSA_JA_ATENDIDA_POR_OUTRA_SAIDA");
    const igual = decidir(linha("C1_no_org_channel", { saida_parecida_depois: true, saida_qualquer_depois: true }));
    expect(igual.motivos).toEqual(["SAIDA_PARECIDA_DEPOIS"]);
    // Ambíguo também cai com saída posterior de outro tipo.
    expect(decidir(linha("C4_ambiguo_timeout", { saida_qualquer_depois: true })).decisao).toBe("NAO_REENVIAR");
  });

  it("N3: o SQL calcula a tentativa mais nova e a saída posterior de qualquer tipo", () => {
    for (const sql of [sqlListar(), sqlReconferir()]) {
      expect(sql).toContain("tentativa_mais_nova_na_conversa");
      expect(sql).toContain("saida_qualquer_depois");
    }
  });

  it("C1 fora da janela de 24 h: só template; template original vai pelo seletor", () => {
    expect(decidir(linha("C1_no_org_channel", { janela_24h_aberta: false }))).toMatchObject({ decisao: "CANDIDATO", forma: "somente_template", motivos: ["JANELA_24H_FECHADA_SO_TEMPLATE"] });
    expect(decidir(linha("C2_fila_indisponivel", { e_template: true }))).toMatchObject({ decisao: "CANDIDATO", forma: "template_pelo_seletor" });
  });

  it.each([
    ["cliente_escreveu_depois", "CLIENTE_ESCREVEU_DEPOIS"],
    ["saida_parecida_depois", "SAIDA_PARECIDA_DEPOIS"],
    ["evento_atendimento_depois", "EVENTO_DE_ATENDIMENTO_DEPOIS"],
    ["conversa_encerrada", "CONVERSA_ENCERRADA"],
    ["sinal_optout", "SINAL_DE_OPTOUT"],
    ["mensagem_ja_saiu", "MENSAGEM_JA_SAIU"],
  ] as const)("flag %s impede o reenvio", (flag, motivo) => {
    const d = decidir(linha("C1_no_org_channel", { [flag]: true }));
    expect(d.decisao).toBe("NAO_REENVIAR");
    expect(d.motivos).toContain(motivo);
  });

  it("idade acima de 2 h impede; exatamente 120 min ainda passa", () => {
    expect(decidir(linha("C1_no_org_channel", { idade_min: 121 })).motivos).toContain("IDADE_ACIMA_DO_LIMITE");
    expect(decidir(linha("C1_no_org_channel", { idade_min: 120 })).decisao).toBe("CANDIDATO");
  });

  it("humano ativo só impede mensagem de robô; freio só impede origem automática", () => {
    expect(decidir(linha("C1_no_org_channel", { autor: "bot", humano_ativo: true })).motivos).toContain("HUMANO_ATIVO");
    expect(decidir(linha("C1_no_org_channel", { autor: "human", humano_ativo: true })).decisao).toBe("CANDIDATO");
    const pol = politicaDe("cruzeiro ead");
    expect(decidir(linha("C1_no_org_channel", { org: "Cruzeiro EaD", autor: "bot" }), pol)).toMatchObject({ decisao: "NAO_REENVIAR", org_com_freio: true });
    expect(decidir(linha("C1_no_org_channel", { org: "Cruzeiro EaD", autor: "system" }), pol).motivos).toContain("ORG_COM_FREIO");
    expect(decidir(linha("C1_no_org_channel", { org: "Cruzeiro EaD", autor: "human" }), pol).decisao).toBe("CANDIDATO");
    expect(decidir(linha("C1_no_org_channel", { org: "Dna Work", autor: "bot" }), pol).decisao).toBe("CANDIDATO");
  });

  it("N5: resposta de IA que não saiu nunca é candidata", () => {
    expect(decidir(linha("C1_no_org_channel", { autor: "bot", resposta_ia: true }), politicaDe("nenhuma"))).toMatchObject({ decisao: "NAO_REENVIAR", motivos: ["RESPOSTA_DE_IA_NAO_SE_REENVIA"] });
  });

  it("N6: sem --orgs-com-freio, a Cruzeiro EaD fica com freio; 'nenhuma' abre de propósito", () => {
    expect([...politicaDe(undefined).orgsComFreio]).toEqual(["cruzeiro ead"]);
    expect(decidir(linha("C1_no_org_channel", { org: "Cruzeiro EaD", autor: "bot" }), politicaDe(undefined)).motivos).toContain("ORG_COM_FREIO");
    expect(decidir(linha("C1_no_org_channel", { org: "Cruzeiro EaD", autor: "bot" })).motivos).toContain("ORG_COM_FREIO");
    expect(politicaDe("nenhuma").orgsComFreio.size).toBe(0);
  });

  it("C5 (trava atuou): nunca reenviar", () => {
    expect(decidir(linha("C5_trava_atuou"))).toMatchObject({ decisao: "NAO_REENVIAR", motivos: ["TRAVA_ATUOU"] });
  });

  it("C6 (freio) e C7 (recusa da Meta): fora do escopo", () => {
    expect(decidir(linha("C6_freio")).decisao).toBe("FORA_DO_ESCOPO");
    expect(decidir(linha("C7_meta_definitivo")).decisao).toBe("FORA_DO_ESCOPO");
    expect(decidir(linha("C7_meta_aceitou_e_recusou")).decisao).toBe("FORA_DO_ESCOPO");
  });

  it("AMBÍGUOS (C3, C4, C10) nunca viram candidato automático, com ou sem impedimento", () => {
    const flagsBool = ["cliente_escreveu_depois", "saida_parecida_depois", "evento_atendimento_depois", "conversa_encerrada", "humano_ativo", "janela_24h_aberta", "sinal_optout"] as const;
    for (const c of CLASSES_AMBIGUAS) {
      for (let mascara = 0; mascara < 1 << flagsBool.length; mascara++) {
        const extra: Partial<LinhaBruta> = {};
        flagsBool.forEach((f, i) => ((extra as Record<string, boolean>)[f] = Boolean(mascara & (1 << i))));
        for (const autor of ["human", "bot"]) {
          const d = decidir(linha(c, { ...extra, autor }));
          expect(d.decisao, `${c} ${mascara} ${autor}`).not.toBe("CANDIDATO");
          expect(["REVISAR_AMBIGUO", "NAO_REENVIAR"]).toContain(d.decisao);
        }
      }
    }
  });

  it("ambíguo sem impedimento fica para revisão humana, com o aviso do padrão", () => {
    const d = decidir(linha("C4_ambiguo_timeout"));
    expect(d).toMatchObject({ decisao: "REVISAR_AMBIGUO", forma: "-" });
    expect(d.motivos).toContain("AMBIGUO_NAO_REENVIAR_POR_PADRAO");
    expect(decidir(linha("C3_pendente_sem_desfecho", { status_orfao_no_canal: true })).motivos).toContain("STATUS_ORFAO_NO_CANAL");
  });
});

describe("listar: relatório, resumo e privacidade", () => {
  function banco(): BancoFalso {
    const b = new BancoFalso();
    b.lista = [
      linha("C1_no_org_channel", { message_id: "msg_c1_0001", conversation_id: "conv_c1_0001" }),
      linha("C2_fila_indisponivel", { message_id: "msg_c2_0001", conversation_id: "conv_c2_0001", janela_24h_aberta: false }),
      linha("C3_pendente_sem_desfecho", { message_id: "msg_c3_0001", conversation_id: "conv_c3_0001" }),
      linha("C4_ambiguo_timeout", { message_id: "msg_c4_0001", conversation_id: "conv_c4_0001", cliente_escreveu_depois: true }),
      linha("C5_trava_atuou", { message_id: "msg_c5_0001", conversation_id: "conv_c5_0001" }),
      linha("C6_freio", { message_id: "msg_c6_0001", conversation_id: "conv_c6_0001" }),
      linha("C7_meta_definitivo", { message_id: "msg_c7_0001", conversation_id: "conv_c7_0001" }),
      linha("C10_outros", { message_id: "msg_c10_0001", conversation_id: "conv_c10_0001" }),
    ].map((l) => ({ ...l, content: "SEGREDO DE MENSAGEM", waJid: "5511999999999@s.whatsapp.net", nome: "Fulano", telefone: "+5511999999999" }) as Row);
    b.resumo.Q3 = [{ org: "Cruzeiro EaD", rascunhos: 2, conversas: 2 }];
    b.resumo.Q5 = new Error("tempo esgotado (60000 ms)");
    return b;
  }

  it("conta por classe e por decisão, e tolera falha numa consulta de resumo", async () => {
    const r = await listar({ banco: banco(), ini: INI, fim: FIM, politica: politicaDe("Cruzeiro EaD") });
    expect(r.linhas).toHaveLength(8);
    expect(r.porDecisao).toEqual({ CANDIDATO: 2, REVISAR_AMBIGUO: 2, NAO_REENVIAR: 2, FORA_DO_ESCOPO: 2 });
    expect(r.porClasse.C1_no_org_channel).toBe(1);
    expect(r.resumo.find((q) => q.id === "Q3")?.linhas).toEqual([{ org: "Cruzeiro EaD", rascunhos: 2, conversas: 2 }]);
    expect(r.resumo.find((q) => q.id === "Q5")?.estado).toBe("erro");
    expect(r.ini).toBe("2026-12-15 09:55:00");
  });

  it("a saída traz ids e flags e NUNCA conteúdo, nome, telefone ou waJid", async () => {
    const r = await listar({ banco: banco(), ini: INI, fim: FIM, politica: politicaDe("Cruzeiro EaD") });
    const tudo = [listaParaMarkdown(r), listaParaCsv(r.linhas), JSON.stringify(r)].join("\n");
    for (const proibido of ["SEGREDO", "5511999999999", "Fulano", "whatsapp.net"]) expect(tudo).not.toContain(proibido);
    expect(tudo).toContain("msg_c1_0001");
    expect(tudo).toContain("conv_c1_0001");
    const md = listaParaMarkdown(r);
    expect(md).toContain("### C1_no_org_channel (1)");
    expect(md).toContain("Fora da recuperação");
    expect(md).not.toContain("msg_c7_0001"); // C6 e C7 só nas contagens do markdown; ids no CSV e no JSON
    expect(listaParaCsv(r.linhas)).toContain("msg_c7_0001");
    expect(md).toMatch(/Somente leitura.*não envia nem reenvia/);
  });

  it("CSV tem cabeçalho fixo e uma linha por mensagem", async () => {
    const r = await listar({ banco: banco(), ini: INI, fim: FIM, politica: politicaDe("") });
    const linhas = listaParaCsv(r.linhas).trim().split("\n");
    expect(linhas).toHaveLength(9);
    expect(linhas[0].startsWith("classe,decisao_sugerida,forma,motivos,org,conversation_id,message_id")).toBe(true);
  });

  it("sem freio informado, avisa", async () => {
    const r = await listar({ banco: banco(), ini: INI, fim: FIM, politica: politicaDe("") });
    expect(r.avisos.join(" ")).toContain("--orgs-com-freio foi informado como 'nenhuma'");
  });

  it("--sem-q5 não roda a Q5", async () => {
    const b = banco();
    await listar({ banco: b, ini: INI, fim: FIM, politica: politicaDe(""), incluirQ5: false });
    expect(b.consultasFeitas.some((s) => s.includes("-- id: Q5"))).toBe(false);
  });
});

describe("reconferir", () => {
  it("o item que mudou cai da lista; o que continua limpo segue; ambíguo exige decisão humana; id inexistente cai", async () => {
    const b = new BancoFalso();
    b.lista = [
      linha("C1_no_org_channel", { message_id: "msg_ok_0001" }),
      linha("C1_no_org_channel", { message_id: "msg_cliente_01", cliente_escreveu_depois: true }),
      linha("C2_fila_indisponivel", { message_id: "msg_saiu_0001", mensagem_ja_saiu: true }),
      linha("C4_ambiguo_timeout", { message_id: "msg_amb_0001" }),
    ].map(comoRow);
    const r = await reconferir({ banco: b, ids: ["msg_ok_0001", "msg_cliente_01", "msg_saiu_0001", "msg_amb_0001", "msg_sumiu_001"], politica: politicaDe("") });
    const por = Object.fromEntries(r.itens.map((i) => [i.message_id, i]));
    expect(por.msg_ok_0001).toMatchObject({ ainda_elegivel: true, motivo_elegibilidade: "SEM_IMPEDIMENTO", exige_decisao_humana: false });
    expect(por.msg_cliente_01).toMatchObject({ ainda_elegivel: false, motivo_elegibilidade: "CLIENTE_ESCREVEU_DEPOIS" });
    expect(por.msg_saiu_0001.ainda_elegivel).toBe(false);
    expect(por.msg_amb_0001).toMatchObject({ ainda_elegivel: true, exige_decisao_humana: true });
    expect(r.naoEncontrados).toEqual(["msg_sumiu_001"]);
    expect(r.totais).toEqual({ solicitados: 5, elegiveis: 2, caem: 3 });
    expect(reconferirParaMarkdown(r)).toContain("msg_sumiu_001");
  });

  it("passa os ids como variável do psql, nunca dentro do SQL", async () => {
    const b = new BancoFalso();
    await reconferir({ banco: b, ids: ["msg_ok_0001"], politica: politicaDe("") });
    expect(b.consultasFeitas.at(-1)).toContain(":'ids'");
    expect(b.consultasFeitas.at(-1)).not.toContain("msg_ok_0001");
  });
});

describe("conferir: exatamente uma saída nova", () => {
  const base = { conversation_id: "conv_x_0001", org: "Dna Work", tipo: "text", e_template: false, saidas_novas_falhas: 0, saidas_novas_de_outro_tipo: 0 };

  it("1 = OK, 2 = DUPLICOU, 0 = NAO_SAIU", async () => {
    const b = new BancoFalso();
    b.conferencia = [
      { ...base, message_id: "msg_a_000001", conversation_id: "conv_a_0001", saidas_novas_ok: 1 },
      { ...base, message_id: "msg_b_000001", conversation_id: "conv_b_0001", saidas_novas_ok: 2 },
      { ...base, message_id: "msg_c_000001", conversation_id: "conv_c_0001", saidas_novas_ok: 0, saidas_novas_falhas: 1 },
      { ...base, message_id: "msg_d_000001", conversation_id: "conv_d_0001", saidas_novas_ok: 0, saidas_novas_de_outro_tipo: 1 },
    ];
    const r = await conferir({ banco: b, ids: ["msg_a_000001", "msg_b_000001", "msg_c_000001", "msg_d_000001", "msg_e_000001"], reenviadoEm: "2026-12-15T12:30:00Z" });
    const por = Object.fromEntries(r.itens.map((i) => [i.message_id, i]));
    expect(por.msg_a_000001.veredito).toBe("OK");
    expect(por.msg_b_000001.veredito).toBe("DUPLICOU");
    expect(por.msg_b_000001.aviso).toContain("avisar o dono");
    expect(por.msg_c_000001).toMatchObject({ veredito: "NAO_SAIU" });
    expect(por.msg_c_000001.aviso).toContain("falhou de novo");
    expect(por.msg_d_000001.aviso).toContain("outro tipo");
    expect(r.totais).toEqual({ OK: 1, DUPLICOU: 1, NAO_SAIU: 2 });
    expect(r.naoEncontrados).toEqual(["msg_e_000001"]);
    expect(r.reenviadoEm).toBe("2026-12-15 12:30:00");
    expect(conferirParaMarkdown(r)).toContain("Há duplicidade: avisar o dono");
  });

  it("dois originais do mesmo tipo na mesma conversa esperam duas saídas", async () => {
    const b = new BancoFalso();
    b.conferencia = [
      { ...base, message_id: "msg_f_000001", saidas_novas_ok: 2 },
      { ...base, message_id: "msg_g_000001", saidas_novas_ok: 2 },
    ];
    const r = await conferir({ banco: b, ids: ["msg_f_000001", "msg_g_000001"], reenviadoEm: "2026-12-15 12:30" });
    expect(r.itens.map((i) => [i.esperado, i.veredito])).toEqual([[2, "OK"], [2, "OK"]]);
  });

  it("veredito puro", () => {
    expect([veredito(1, 1), veredito(1, 2), veredito(1, 0), veredito(2, 1)]).toEqual(["OK", "DUPLICOU", "NAO_SAIU", "NAO_SAIU"]);
  });
});

describe("garantias: só leitura, sem envio, sem conteúdo", () => {
  it.each([
    ["usuário que não é de leitura", { ...IDENTIDADE_OK, usuario: "crm_admin" }],
    ["leitura-escrita", { ...IDENTIDADE_OK, somenteLeitura: "off" }],
    ["superusuário", { ...IDENTIDADE_OK, superusuario: true }],
    ["permissão de escrita", { ...IDENTIDADE_OK, permissoesDeEscrita: 3 }],
  ])("recusa rodar com %s, sem executar consulta alguma de dados", async (_nome, id) => {
    const b = new BancoFalso(id);
    await expect(listar({ banco: b, ini: INI, fim: FIM, politica: politicaDe("") })).rejects.toBeInstanceOf(ConexaoNaoELeituraError);
    await expect(reconferir({ banco: b, ids: ["msg_ok_0001"], politica: politicaDe("") })).rejects.toBeInstanceOf(ConexaoNaoELeituraError);
    await expect(conferir({ banco: b, ids: ["msg_ok_0001"], reenviadoEm: "2026-12-15 12:30" })).rejects.toBeInstanceOf(ConexaoNaoELeituraError);
    expect(b.consultasFeitas).toEqual([]);
  });

  it("o banco real só aceita o serviço crm_leitura", () => {
    expect(() => new PsqlBanco("crm_producao")).toThrow(ConexaoNaoELeituraError);
    expect(() => new PsqlBanco("crm_leitura")).not.toThrow();
  });

  it("todas as consultas passam no lint de leitura e privacidade", () => {
    for (const q of todasAsConsultas()) expect(lintRecuperacao(q.sql), q.id).toEqual([]);
    expect(todasAsConsultas().map((q) => q.id)).toEqual(["LISTA", "RECONFERIR", "CONFERIR", "Q2", "Q3", "Q4", "Q5"]);
  });

  it("o lint continua barrando conteúdo, escrita e leitura do texto de erro", () => {
    expect(lintRecuperacao(`SELECT m.content FROM messages m`)).not.toEqual([]);
    expect(lintRecuperacao(`SELECT m."sendError" FROM messages m`)).not.toEqual([]);
    expect(lintRecuperacao(`SELECT t.error FROM ai_simple_turn_logs t`)).not.toEqual([]);
    expect(lintRecuperacao(`SELECT t."inboundText" FROM ai_simple_turn_logs t`)).not.toEqual([]);
    expect(lintRecuperacao(`SELECT c."waJid" FROM contacts c`)).not.toEqual([]);
    expect(lintRecuperacao(`UPDATE messages SET "sendStatus" = 'pending'`)).not.toEqual([]);
    expect(lintRecuperacao(`SELECT 1; DELETE FROM messages`)).not.toEqual([]);
  });

  it("as consultas de lista não selecionam nem derivam conteúdo, nome, telefone, e-mail nem waJid", () => {
    for (const q of [sqlListar(), sqlReconferir(), sqlConferir()]) {
      expect(q).not.toMatch(/\bcontent\b|waJid|phone|telefone|email|\bcpf\b|payload|inboundText|llmOutput|\bprompt\b|\breply\b/i);
      expect(q).not.toMatch(/\b(length|md5|encode|digest)\s*\(\s*\w*\.?"?(content|sendError)/i);
      expect(q).not.toMatch(/SELECT[^;]*\bsendError\b[^;]*FROM[^;]*AS\s+\w*erro/i);
    }
  });

  it("o código deste script não tem como enviar: nenhum modo de envio, rede, Redis nem escrita", () => {
    const dir = fileURLToPath(new URL(".", import.meta.url));
    for (const arq of ["recuperacao.ts", "candidatos-recuperacao.ts", "candidatos-recuperacao.sh"]) {
      const fonte = readFileSync(`${dir}${arq}`, "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\/\/|\*|\/\*|#)/.test(l))
        .join("\n");
      expect(fonte, arq).not.toMatch(/\bfetch\s*\(|https?:\/\/|ioredis|bullmq|redis\.|axios|sendMessage|sendText|--enviar|--reenviar\b|\bcurl\b/i);
      expect(fonte, arq).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE)\b/i);
    }
  });
});

describe("entradas", () => {
  it("ids: valida formato, tira duplicata e recusa lista vazia ou injeção", () => {
    expect(validarIds(["msg_a_000001", "msg_a_000001", " msg_b_000001 "])).toEqual(["msg_a_000001", "msg_b_000001"]);
    expect(() => validarIds([])).toThrow(UsoInvalidoRecuperacaoError);
    expect(() => validarIds(["x'; DROP TABLE messages;--"])).toThrow(UsoInvalidoRecuperacaoError);
    expect(() => validarIds(["a,b"])).toThrow(UsoInvalidoRecuperacaoError);
  });

  it("lê um id por linha ou CSV com a coluna message_id (como o CSV do modo listar)", () => {
    expect(lerIds("# aprovados\nmsg_a_000001\nmsg_b_000001\n")).toEqual(["msg_a_000001", "msg_b_000001"]);
    expect(lerIds(`classe,message_id,org\nC1_no_org_channel,msg_a_000001,"Dna Work"\nC2_fila_indisponivel,msg_b_000001,Dna Work\n`)).toEqual(["msg_a_000001", "msg_b_000001"]);
  });

  it("janela: formatos aceitos, ordem e teto de 14 dias", () => {
    expect(validarJanela("2026-12-15T09:55:00Z", "2026-12-15 11:00")).toEqual({ ini: "2026-12-15 09:55:00", fim: "2026-12-15 11:00:00" });
    expect(() => validarJanela("ontem", FIM)).toThrow(UsoInvalidoRecuperacaoError);
    expect(() => validarJanela(FIM, INI)).toThrow(UsoInvalidoRecuperacaoError);
    expect(() => validarJanela("2026-11-01 00:00", "2026-12-15 00:00")).toThrow(UsoInvalidoRecuperacaoError);
  });

  it("política de freio normaliza nomes", () => {
    expect([...politicaDe(" Cruzeiro EaD , dna work ").orgsComFreio]).toEqual(["cruzeiro ead", "dna work"]);
  });
});
