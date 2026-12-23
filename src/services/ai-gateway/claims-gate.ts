/**
 * Porta da conferência de afirmações (turn.ts, `unproven`): a ida ao modelo que confere "o que a mensagem diz que foi feito
 * ou que alguém fará" só é dispensada quando a mensagem não tem NENHUM vocabulário de ação feita, promessa, terceiro
 * (equipe, pessoa) ou comparação de preço. Na dúvida, confere: o marcador é largo de propósito.
 */
const MARKERS = [
  // ação feita, em primeira pessoa ou particípio (mandei, enviei, anotei, registrado, avisada, consegui...)
  /\b\w{2,}(?:ei|ado|ada|ados|adas|ido|ida|idos|idas)\b/i,
  /\b(?:fiz|feito|feita|fizemos|consegui|conseguimos|pus|coloquei|abri|tirei|pedi|deixei|ja esta|ja ficou|pronto|pronta|resolvido)\b/i,
  // promessa ou ação futura
  /\b(?:vou|vai|vamos|vao|ira|irao|irei|farei|faremos|retorn\w*|confirm\w*|aprov\w*|garant\w*|prometo|prazo|amanha|depois|logo mais|em breve|ate (?:o fim|amanha|hoje))\b/i,
  // terceiros
  /\b(?:equipe|time|consultor\w*|atendente\w*|pessoa|alguem|humano|setor|gerente|supervisor\w*|central|responsavel)\b/i,
  // ações do atendimento pelo nome
  /\b(?:anot\w*|registr\w*|avis\w*|encaminh\w*|envi\w*|mand\w*|reserv\w*|agend\w*|transfer\w*|alter\w*|cadastr\w*|\w*screvi|preenchi|inclui|conclui|emiti|recebi|formulario|link|cartao|proposta)\b/i,
  // comparação de preço (só vale com consulta específica)
  /\b(?:mais barat\w*|mais car\w*|menor (?:valor|preco)|maior (?:valor|preco|desconto)|melhor (?:condicao|preco|valor))\b/i,
];

const fold = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** A mensagem pode afirmar ação, promessa ou comparação? `false` só quando nenhum marcador aparece. */
export function mayClaim(text: string): boolean {
  const t = fold(text ?? "");
  if (!t.trim()) return false;
  return MARKERS.some((m) => m.test(t));
}
