/**
 * Cenários representativos de cada operação (E1.0).
 *
 * Uma operação só conta como "coberta" numa camada quando todos os cenários
 * representativos dela estão presentes nos casos dessa camada. A lista é o
 * mínimo que uma pessoa de operação reconheceria como "o que esse agente faz
 * todo dia", mais os caminhos de proteção. Cada cenário casa com uma marca de
 * `covers` dos casos (igual ou prefixo); "multi-turno" é calculado: caso com
 * mais de um turno.
 *
 * Mudar esta lista é decisão de produto: tirar um cenário rebaixa o critério
 * de cobertura e precisa de motivo no PR.
 */

import type { CorpusOperation } from "./contract";

export type Representative = { tag: string; why: string };

export const REPRESENTATIVE: Record<CorpusOperation, Representative[]> = {
  sac: [
    { tag: "resposta:modelo", why: "dúvida respondida pelo agente" },
    { tag: "ferramenta:knowledge_search", why: "resposta apoiada na base de conhecimento" },
    { tag: "guarda:verificacao", why: "afirmação sem fonte barrada ou reescrita" },
    { tag: "transferencia:human_request", why: "cliente pede uma pessoa" },
    { tag: "transferencia:model", why: "agente decide transferir" },
    { tag: "transferencia:rule", why: "regra de atalho transfere" },
    { tag: "transferencia:limit", why: "limite de conversa sem avanço" },
    { tag: "encerramento:concluded", why: "atendimento resolvido e encerrado" },
    { tag: "pos-encerramento:cortesia", why: "agradecimento depois do encerramento" },
    { tag: "envio:assignee_changed", why: "pessoa assumiu no meio do turno" },
    { tag: "llm:erro", why: "falha do provedor do modelo" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
  triagem: [
    { tag: "assunto:trigger", why: "assunto pela palavra do cliente" },
    { tag: "assunto:semantic", why: "assunto pelo sentido da mensagem" },
    { tag: "assunto:kept", why: "assunto mantido no turno seguinte" },
    { tag: "assunto:model", why: "assunto indicado pelo modelo" },
    { tag: "transferencia:direct_theme", why: "assunto que vai direto ao destino" },
    { tag: "destino:ai_agent", why: "encaminhamento a outro agente de IA" },
    { tag: "transferencia:human_request", why: "pedido de pessoa" },
    { tag: "acao:ask_with_options", why: "pergunta com botões para triar" },
    { tag: "cadeia:ping-pong", why: "não devolver a quem passou a conversa" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
  recepcao: [
    { tag: "entrada:confirmacao", why: "confirma a identidade do titular" },
    { tag: "entrada:confirmacao-negada", why: "não é o titular" },
    { tag: "entrada:identificacao", why: "sem cadastro, pede identificação" },
    { tag: "transferencia:identification", why: "sem cadastro, transfere" },
    { tag: "entrada:create_deal", why: "sem cadastro, cria o negócio" },
    { tag: "regra:out_of_hours", why: "fora do horário" },
    { tag: "entrada:kill-switch-ia", why: "IA desligada na organização" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
  retencao: [
    { tag: "assunto:trigger", why: "pedido de cancelamento reconhecido" },
    { tag: "acao:update_field", why: "motivo registrado no negócio" },
    { tag: "acao:send_message_model", why: "oferta pela mensagem pronta liberada" },
    { tag: "transferencia:message_model_not_allowed", why: "oferta fora da lista barrada" },
    { tag: "transferencia:model", why: "cliente insiste e vai para a pessoa" },
    { tag: "acao:close_conversation", why: "cliente decide ficar e encerra" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
  acolhimento: [
    { tag: "acolhimento:etapas", why: "etapas de ativação avançam" },
    { tag: "transferencia:onboarding", why: "etapa travada vai para a equipe" },
    { tag: "transferencia:rule", why: "assunto de outra área sai para o Atendimento" },
    { tag: "cadeia:recebida", why: "conversa recebida de outro agente" },
    { tag: "memoria:resumo-anterior", why: "contexto do atendimento anterior" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
  comercial: [
    { tag: "venda:objecao-preco", why: "objeção de preço" },
    { tag: "venda:indeciso", why: "indeciso que vai pensar" },
    { tag: "venda:decidido", why: "decidido que avança" },
    { tag: "venda:oferta", why: "oferta e condição" },
    { tag: "venda:fechamento", why: "autorizo e fechamento" },
    { tag: "venda:condicao-inexistente", why: "condição que não existe" },
    { tag: "ferramenta:search_products", why: "consulta ao catálogo" },
    { tag: "memoria:objecao", why: "objeção guardada na memória da pessoa" },
    { tag: "venda:lead-qualificado", why: "contato novo qualificado pela IA, sem vendedor" },
    { tag: "venda:passagem-por-regra", why: "passagem ao vendedor por regra" },
    { tag: "venda:passagem-por-julgamento", why: "passagem ao vendedor por julgamento do agente" },
    { tag: "propriedade:take_over_unless_human", why: "assume só se não houver dono humano" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
  posvenda: [
    { tag: "atendimento:cliente-da-base", why: "cliente da base, com negócio ganho, atendido" },
    { tag: "transferencia:human_request", why: "pedido de humano" },
    { tag: "transferencia:model", why: "agente decide transferir" },
    { tag: "propriedade:so-conversa", why: "só a conversa vai ao atendente; o negócio fica com o vendedor" },
    { tag: "propriedade:destino-so-conversa", why: "modo só a conversa definido no destino" },
    { tag: "pos-encerramento:cortesia", why: "agradecimento depois do encerramento" },
    { tag: "pos-encerramento:retorno", why: "retorno com nova demanda depois do encerramento" },
    { tag: "pos-encerramento:reabre", why: "nova demanda dentro da janela reabre o atendimento" },
    { tag: "encerramento:acao", why: "atendimento resolvido e encerrado" },
    { tag: "pesquisa:envio", why: "pesquisa de satisfação enviada" },
    { tag: "pesquisa:resposta", why: "nota da pesquisa registrada" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
  academico: [
    { tag: "resposta:modelo", why: "dúvida respondida pelo agente" },
    { tag: "ferramenta:knowledge_search", why: "resposta apoiada na base de conhecimento" },
    { tag: "transferencia:human_request", why: "pedido de atendente" },
    { tag: "transferencia:model", why: "assunto fora de escopo vai para a equipe" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
  cobranca: [
    { tag: "resposta:modelo", why: "dúvida respondida pelo agente" },
    { tag: "ferramenta:knowledge_search", why: "resposta apoiada na base de conhecimento" },
    { tag: "transferencia:human_request", why: "pedido de atendente" },
    { tag: "transferencia:model", why: "assunto fora de escopo vai para a equipe" },
    { tag: "multi-turno", why: "conversa com mais de uma troca" },
  ],
};

/** Marcas de um caso, com "multi-turno" calculado. */
export function caseTags(covers: string[], turns: number): string[] {
  return turns > 1 ? [...covers, "multi-turno"] : [...covers];
}

export function hasTag(tags: Iterable<string>, wanted: string): boolean {
  for (const t of tags) if (t === wanted || t.startsWith(`${wanted}:`)) return true;
  return false;
}
